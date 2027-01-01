import assert from 'node:assert/strict';
import test from 'node:test';
import { CommandHandler } from '../src/lib/command-handler.js';
import { InteractionBridge } from '../src/lib/interaction-bridge.js';
import { WorkspacePolicy } from '../src/lib/workspace-policy.js';
import type { MessageTransport, TransportEnvelope } from '../src/types.js';
import { fixtureWorkspace, fixtureWorkspaceRegistry } from './workspace-fixture.js';

type Listener = (...args: never[]) => unknown;

function fakeCordis() {
  const listeners = new Map<string, Listener[]>();
  return {
    ctx: {
      on(name: string, listener: Listener): () => void {
        const list = listeners.get(name) ?? [];
        list.push(listener);
        listeners.set(name, list);
        return () => {
          const index = list.indexOf(listener);
          if (index >= 0) list.splice(index, 1);
        };
      },
    },
    registered(name: string): number {
      return listeners.get(name)?.length ?? 0;
    },
    fire(name: string, ...args: unknown[]): unknown {
      const listener = listeners.get(name)?.[0];
      assert.ok(listener, `no listener registered for ${name}`);
      return listener(...(args as never[]));
    },
  };
}

const registry = fixtureWorkspaceRegistry([
  fixtureWorkspace({ id: 'ws-1', path: '/work/a', title: 'Project A', sessionIds: ['sess-1'] }),
]);

function policy(scopes: readonly string[] = ['read', 'approve']): WorkspacePolicy {
  return new WorkspacePolicy({ workspaces: [{ id: 'ws-1', name: 'Project A' }], scopes: scopes as never });
}

type SentMessage = TransportEnvelope & {
  kind?: string;
  data?: { interactionId?: string; resolution?: string; [key: string]: unknown };
  result?: unknown;
  error?: { code?: string };
};

class FakeTransport implements MessageTransport {
  readonly connected = true;
  readonly sent: SentMessage[] = [];

  send(message: TransportEnvelope): void {
    this.sent.push(message as SentMessage);
  }
}

function build(
  scopes: readonly string[] = ['read', 'approve'],
  options: { watching?: boolean; graceMs?: number; ttlMs?: number; fixedApproval?: boolean; audienceThrows?: boolean; logs?: string[];
    lineage?: { complete: boolean; rootSessionId?: string; ancestorSessionIds?: readonly string[]; throws?: boolean } } = {},
) {
  const cordis = fakeCordis();
  const transport = new FakeTransport();
  const state = { audienceCalls: 0, watching: options.watching ?? true, lineageCalls: [] as string[], lineageSignals: [] as unknown[] };
  const logs = options.logs ?? [];
  const bridge = new InteractionBridge({
    ctx: options.lineage ? {
      ...cordis.ctx,
      sessionQuery: {
        traceSession: async (sessionId, signal) => {
          state.lineageCalls.push(sessionId);
          state.lineageSignals.push(signal);
          if (options.lineage?.throws) throw new Error('lineage unavailable');
          const complete = options.lineage?.complete ?? false;
          const rootSessionId = options.lineage?.rootSessionId;
          return {
            complete,
            ancestors: (options.lineage?.ancestorSessionIds ?? []).map((id) => ({ header: { id } })),
            ...(rootSessionId ? { root: { header: { id: rootSessionId } } } : {}),
          };
        },
      },
    } : cordis.ctx,
    workspaceRegistry: registry,
    policy: policy(scopes),
    deviceId: 'dev-1',
    emit: (event) => transport.send(event),
    graceMs: options.graceMs,
    logger: { info: (message) => logs.push(message) },
    audience: async () => {
      state.audienceCalls += 1;
      if (options.audienceThrows) throw new Error('server offline');
      return {
        watching: state.watching, ttlMs: options.ttlMs ?? 600_000, fixedApproval: options.fixedApproval ?? true,
      };
    },
  });
  bridge.attach();
  return { bridge, cordis, transport, state, logs };
}

const tick = () => new Promise((resolve) => setTimeout(resolve, 0));
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function approvalRequest(signal?: AbortSignal) {
  return {
    agent: { id: 'sess-1' },
    toolName: 'bash',
    callId: 'call-1',
    reason: 'restart Chrome',
    displayReason: { en: 'Restart Chrome', zh: '重启 Chrome' },
    ...(signal ? { signal } : {}),
  };
}

test('offline handoff restores desktop immediately without an implicit decision', async () => {
  const { bridge, cordis, transport } = build();
  let desktopCalled = 0;
  const result = cordis.fire('approval/request', approvalRequest(), () => {
    desktopCalled++;
    return Promise.resolve('rejected');
  }) as Promise<string>;
  await tick();
  const interactionId = String(bridge.pendingForDesktop()[0]?.interactionId);
  bridge.handoffAllToDesktop();
  bridge.handoffAllToDesktop();
  assert.equal(await result, 'rejected');
  assert.equal(desktopCalled, 1);
  assert.equal(transport.sent.find((message) => message.kind === 'interaction.resolved')?.data?.resolution, 'desktop');
  assert.throws(() => bridge.respond({ interactionId, kind: 'approval', decision: 'allow-once' }), /no longer pending/);
});

test('local owner takeover withdraws the phone before opening the desktop', async () => {
  const { bridge, cordis, transport } = build();
  let desktopCalled = 0;
  const result = cordis.fire('approval/request', approvalRequest(), () => {
    desktopCalled++;
    assert.equal(transport.sent.at(-1)?.data?.resolution, 'desktop');
    return Promise.resolve('rejected');
  }) as Promise<string>;
  await tick();
  const pending = bridge.pendingForDesktop();
  assert.equal(pending.length, 1);
  assert.equal(pending[0]?.title, 'bash');
  assert.equal(bridge.takeover(String(pending[0]?.interactionId)), true);
  assert.equal(bridge.pendingForDesktop().length, 0);
  assert.equal(bridge.takeover(String(pending[0]?.interactionId)), false);
  assert.throws(() => bridge.respond({ interactionId: String(pending[0]?.interactionId), kind: 'approval', decision: 'allow-once' }), /no longer pending/);
  assert.equal(await result, 'rejected');
  assert.equal(desktopCalled, 1);
});

test('a phone decision wins before desktop takeover and cannot be replayed', async () => {
  const { bridge, cordis, transport } = build();
  let desktopCalled = 0;
  const result = cordis.fire('approval/request', approvalRequest(), () => {
    desktopCalled++;
    return Promise.resolve('rejected');
  }) as Promise<string>;
  await tick();
  const interactionId = String(bridge.pendingForDesktop()[0]?.interactionId);
  bridge.respond({ interactionId, kind: 'approval', decision: 'allow-once' });
  assert.equal(bridge.takeover(interactionId), false);
  assert.equal(await result, 'allowed-once');
  assert.equal(desktopCalled, 0);
  assert.equal(transport.sent.find((message) => message.kind === 'interaction.resolved')?.data?.resolution, 'remote');
});

test('Server TTL determines pending window instead of the local 60s legacy grace', async () => {
  const { bridge, cordis, transport } = build();
  const result = cordis.fire('approval/request', approvalRequest(), () => Promise.resolve('rejected')) as Promise<string>;
  await tick();
  const request = transport.sent.find((message) => message.kind === 'interaction.request');
  assert.ok(request?.data);
  const created = Date.parse(String(request.data.createdAt));
  const deadline = Date.parse(String(request.data.expiresAt));
  assert.equal(deadline - created, 599_000);
  bridge.respond({ interactionId: String(request.data.interactionId), kind: 'approval', decision: 'reject' });
  assert.equal(await result, 'rejected');
});

test('one-day Server TTL is accepted with one second reserved for transit', async () => {
  const { bridge, cordis, transport } = build(['read', 'approve'], { graceMs: 86_400_000, ttlMs: 86_400_000 });
  const result = cordis.fire('approval/request', approvalRequest(), () => Promise.resolve('rejected')) as Promise<string>;
  await tick();
  const request = transport.sent.find((message) => message.kind === 'interaction.request');
  assert.ok(request?.data);
  assert.equal(Date.parse(String(request.data.expiresAt)) - Date.parse(String(request.data.createdAt)), 86_399_000);
  bridge.respond({ interactionId: String(request.data.interactionId), kind: 'approval', decision: 'reject' });
  assert.equal(await result, 'rejected');
});

test('Server TTL above one day fails closed to the desktop chain', async () => {
  const { cordis, transport } = build(['read', 'approve'], { graceMs: 86_400_000, ttlMs: 86_400_001 });
  const result = await cordis.fire('approval/request', approvalRequest(), () => Promise.resolve('rejected'));
  assert.equal(result, 'rejected');
  assert.equal(transport.sent.some((message) => message.kind === 'interaction.request'), false);
});

test('Server TTL caps the phone window, and the connector rejects a late answer before handoff', async () => {
  const { bridge, cordis, transport } = build(['read', 'approve'], { graceMs: 60_000, ttlMs: 1_300 });
  let desktopCalled = 0;
  const result = cordis.fire('approval/request', approvalRequest(), () => {
    desktopCalled += 1;
    return Promise.resolve('rejected');
  }) as Promise<string>;
  await tick();
  const request = transport.sent.find((message) => message.kind === 'interaction.request');
  assert.ok(request?.data);
  assert.equal(Date.parse(String(request.data.expiresAt)) - Date.parse(String(request.data.createdAt)), 300);
  const interactionId = String(request.data.interactionId);
  await sleep(310);
  assert.throws(() => bridge.respond({ interactionId, kind: 'approval', decision: 'allow-once' }),
    /no longer pending|window has closed/);
  assert.equal(await result, 'rejected');
  assert.equal(desktopCalled, 1);
});


test('a watching phone answers without starting the desktop prompt', async () => {
  const { bridge, cordis, transport, state } = build();
  let desktopCalled = 0;
  const result = cordis.fire('approval/request', approvalRequest(), () => {
    desktopCalled += 1;
    return new Promise<string>(() => undefined);
  }) as Promise<string>;
  await tick();
  assert.equal(state.audienceCalls, 1);
  assert.equal(desktopCalled, 0);

  const request = transport.sent.find((message) => message.kind === 'interaction.request');
  assert.ok(request?.data?.interactionId);
  const requestData = request.data;
  assert.equal(requestData.kind, 'approval');
  assert.equal(requestData.title, 'bash');
  assert.equal(requestData.reason, 'Restart Chrome');
  assert.equal(requestData.workspaceId, 'ws-1');
  assert.equal(requestData.workspaceName, 'Project A');

  bridge.respond({ interactionId: String(requestData.interactionId), kind: 'approval', decision: 'allow-once' });
  assert.equal(await result, 'allowed-once');
  assert.equal(desktopCalled, 0);
  const resolved = transport.sent.find((message) => message.kind === 'interaction.resolved');
  assert.equal(resolved?.data?.resolution, 'remote');
});

test('the desktop takes over after the Server TTL margin and the phone copy is withdrawn first', async () => {
  const { bridge, cordis, transport } = build(['read', 'approve'], { watching: true, ttlMs: 1_300 });
  let desktopCalled = 0;
  const result = cordis.fire('approval/request', approvalRequest(), () => {
    desktopCalled += 1;
    return Promise.resolve('allowed-once');
  }) as Promise<string>;
  await sleep(450);

  assert.equal(desktopCalled, 1);
  assert.equal(await result, 'allowed-once');
  const kinds = transport.sent.map((message) => `${message.kind}:${message.data?.resolution ?? ''}`);
  assert.deepEqual(kinds.filter((kind) => kind.startsWith('interaction.resolved')), ['interaction.resolved:desktop']);
  const request = transport.sent.find((message) => message.kind === 'interaction.request');
  const interactionId = String(request?.data?.interactionId ?? '');
  assert.ok(interactionId);
  assert.throws(
    () => bridge.respond({ interactionId, kind: 'approval', decision: 'reject' }),
    /no longer pending/,
  );
});

test('no watching phone leaves the desktop chain untouched', async () => {
  const { cordis, transport, state } = build(['read', 'approve'], { watching: false });
  const result = await cordis.fire('approval/request', approvalRequest(), () => Promise.resolve('rejected'));
  assert.equal(result, 'rejected');
  assert.equal(state.audienceCalls, 1);
  assert.equal(transport.sent.length, 0);
});

test('an audience failure falls back to the desktop', async () => {
  const { cordis, transport } = build(['read', 'approve'], { audienceThrows: true });
  const result = await cordis.fire('approval/request', approvalRequest(), () => Promise.resolve('rejected'));
  assert.equal(result, 'rejected');
  assert.equal(transport.sent.length, 0);
});

test('scopes without approve leave the desktop chain untouched', async () => {
  const { cordis, transport, state } = build(['read', 'prompt']);
  assert.equal(cordis.registered('approval/request'), 1);
  const result = await cordis.fire('approval/request', approvalRequest(), () => Promise.resolve('rejected'));
  assert.equal(result, 'rejected');
  assert.equal(state.audienceCalls, 0);
  assert.equal(transport.sent.length, 0);
});

test('questions relay options and reject unknown selections', async () => {
  const { bridge, cordis, transport } = build();
  const result = cordis.fire('user-questions/request', {
    agent: { id: 'sess-1' },
    questions: [{
      id: 'q1',
      question: 'Restart Chrome?',
      header: '浏览器授权',
      options: [{ label: '允许重启 Chrome' }, { label: '暂不允许' }],
    }],
    wait: { callId: 'call-9' },
  }, () => new Promise(() => undefined)) as Promise<{ answers: { id: string; selected: string[] }[] }>;
  await tick();
  const request = transport.sent.find((message) => message.kind === 'interaction.request');
  assert.ok(request?.data?.interactionId);
  const requestData = request.data;
  assert.equal(requestData.kind, 'question');
  const questions = requestData.questions as { id: string; options?: unknown[] }[];
  assert.equal(questions[0]?.id, 'q1');
  assert.equal(questions[0]?.options?.length, 2);

  assert.throws(
    () => bridge.respond({
      interactionId: String(requestData.interactionId),
      kind: 'question',
      answers: [{ id: 'q1', selected: ['not-an-option'] }],
    }),
    /not offered/,
  );
  bridge.respond({
    interactionId: String(requestData.interactionId),
    kind: 'question',
    answers: [{ id: 'q1', selected: ['允许重启 Chrome'] }],
  });
  assert.deepEqual(await result, { answers: [{ id: 'q1', selected: ['允许重启 Chrome'] }] });
});

test('aborting the DSH request settles the phone prompt as cancelled', async () => {
  const { cordis, transport } = build();
  const controller = new AbortController();
  const result = cordis.fire('approval/request', approvalRequest(controller.signal),
    () => new Promise(() => undefined)) as Promise<string>;
  await tick();
  controller.abort();
  assert.equal(await result, 'cancelled');
  assert.equal(
    transport.sent.find((message) => message.kind === 'interaction.resolved')?.data?.resolution,
    'cancelled',
  );
});

test('command handler routes interaction.respond to the bridge', async () => {
  const { bridge, cordis, transport } = build();
  const pending = cordis.fire('approval/request', approvalRequest(),
    () => new Promise(() => undefined)) as Promise<string>;
  await tick();
  const request = transport.sent.find((message) => message.kind === 'interaction.request');
  assert.ok(request?.data?.interactionId);
  const interactionId = String(request.data.interactionId);
  const commandTransport = new FakeTransport();
  const handler = new CommandHandler({
    transport: commandTransport,
    host: {},
    interactions: bridge,
  });
  await handler.handle({
    v: 1,
    type: 'command',
    requestId: 'req-int-1',
    method: 'interaction.respond',
    params: { interactionId, kind: 'approval', decision: 'allow-once' },
  });
  assert.equal(await pending, 'allowed-once');
  assert.deepEqual(commandTransport.sent[0]?.result, { accepted: true, interactionId });
});

test('a desktop without the approve scope reports the declined relay', async () => {
  const logs: string[] = [];
  const { cordis, state, transport } = build(['read', 'prompt'], { logs });
  const result = await cordis.fire('approval/request', approvalRequest(), () => Promise.resolve('rejected'));
  assert.equal(result, 'rejected');
  assert.equal(state.audienceCalls, 0);
  assert.equal(transport.sent.length, 0);
  assert.equal(logs.length, 1);
  assert.match(logs[0] ?? '', /kind=approval/);
  assert.match(logs[0] ?? '', /reason=desktop-scope-missing/);
  assert.match(logs[0] ?? '', /session=sess-1/);
  assert.match(logs[0] ?? '', /workspace=ws-1/);
});

test('a session outside every workspace reports the declined relay', async () => {
  const logs: string[] = [];
  const { cordis } = build(['read', 'approve'], { logs });
  await cordis.fire(
    'approval/request',
    { agent: { id: 'sess-elsewhere' }, toolName: 'bash' },
    () => Promise.resolve('rejected'),
  );
  assert.equal(logs.length, 1);
  assert.match(logs[0] ?? '', /reason=session-not-in-workspace/);
  assert.match(logs[0] ?? '', /session=sess-elsewhere/);
});

test('a subagent approval resolves its complete root Session into the granted workspace', async () => {
  const { bridge, cordis, transport, state } = build(['read', 'approve'], {
    lineage: { complete: true, rootSessionId: 'sess-1' },
  });
  let desktopCalls = 0;
  const result = cordis.fire('approval/request', {
    agent: { id: 'sess-subagent' }, toolName: 'bash', reason: 'package the app',
  }, () => {
    desktopCalls += 1;
    return Promise.resolve('rejected');
  }) as Promise<string>;
  await tick();
  const request = transport.sent.find((message) => message.kind === 'interaction.request');
  assert.ok(request?.data);
  assert.equal(request.data.sessionId, 'sess-subagent');
  assert.equal(request.data.workspaceId, 'ws-1');
  assert.deepEqual(state.lineageCalls, ['sess-subagent']);
  assert.equal(desktopCalls, 0);
  bridge.respond({ interactionId: String(request.data.interactionId), kind: 'approval', decision: 'allow-once' });
  assert.equal(await result, 'allowed-once');
  assert.equal(desktopCalls, 0);
});

test('incomplete or failing subagent lineage stays on the desktop', async () => {
  for (const lineage of [
    { complete: false, rootSessionId: 'sess-1' },
    { complete: true },
    { complete: true, rootSessionId: 'sess-unrelated' },
    { complete: true, rootSessionId: 'sess-1', throws: true },
  ]) {
    const { cordis, transport } = build(['read', 'approve'], { lineage });
    const result = await cordis.fire('approval/request', {
      agent: { id: 'sess-subagent' }, toolName: 'bash',
    }, () => Promise.resolve('rejected'));
    assert.equal(result, 'rejected');
    assert.equal(transport.sent.some((message) => message.kind === 'interaction.request'), false);
  }
});

test('direct Sessions and missing approve scope never start a lineage corpus query', async () => {
  const { cordis, state } = build(['read', 'prompt'], {
    lineage: { complete: true, rootSessionId: 'sess-1' },
  });
  const result = await cordis.fire('approval/request', approvalRequest(), () => Promise.resolve('rejected'));
  assert.equal(result, 'rejected');
  assert.deepEqual(state.lineageCalls, []);
  assert.equal(state.audienceCalls, 0);
});

test('a cancelled subagent request passes its signal and never emits a phone card', async () => {
  const { cordis, transport, state } = build(['read', 'approve'], {
    lineage: { complete: true, rootSessionId: 'sess-1' },
  });
  const controller = new AbortController();
  controller.abort();
  let desktopCalls = 0;
  const result = await cordis.fire('approval/request', {
    ...approvalRequest(controller.signal), agent: { id: 'sess-subagent' },
  }, () => {
    desktopCalls += 1;
    return Promise.resolve('rejected');
  });
  assert.equal(result, 'cancelled');
  assert.equal(desktopCalls, 0);
  assert.deepEqual(state.lineageCalls, ['sess-subagent']);
  assert.equal(state.lineageSignals[0], controller.signal);
  assert.equal(transport.sent.some((message) => message.kind === 'interaction.request'), false);
});

test('a subagent user question uses the same complete lineage gate', async () => {
  const { bridge, cordis, transport } = build(['read', 'approve'], {
    lineage: { complete: true, rootSessionId: 'sess-1' },
  });
  const result = cordis.fire('user-questions/request', {
    agent: { id: 'sess-subagent' },
    questions: [{ id: 'q-sub', question: 'Continue packaging?', options: [{ label: 'Yes' }, { label: 'No' }] }],
  }, () => new Promise(() => undefined)) as Promise<{ answers: { id: string; selected: string[] }[] }>;
  await tick();
  const request = transport.sent.find((message) => message.kind === 'interaction.request');
  assert.equal(request?.data?.sessionId, 'sess-subagent');
  assert.equal(request?.data?.workspaceId, 'ws-1');
  bridge.respond({
    interactionId: String(request?.data?.interactionId), kind: 'question',
    answers: [{ id: 'q-sub', selected: ['Yes'] }],
  });
  assert.deepEqual(await result, { answers: [{ id: 'q-sub', selected: ['Yes'] }] });
});

test('the nearest accounted ancestor wins before the root workspace and is still rejected when ungranted', async () => {
  const cordis = fakeCordis();
  const transport = new FakeTransport();
  const bridge = new InteractionBridge({
    ctx: {
      ...cordis.ctx,
      sessionQuery: {
        traceSession: async () => ({
          complete: true,
          ancestors: [{ header: { id: 'sess-parent' } }, { header: { id: 'sess-root' } }],
          root: { header: { id: 'sess-root' } },
        }),
      },
    },
    workspaceRegistry: fixtureWorkspaceRegistry([
      fixtureWorkspace({ id: 'ws-1', path: '/work/a', title: 'Granted root', sessionIds: ['sess-root'] }),
      fixtureWorkspace({ id: 'ws-2', path: '/work/b', title: 'Ungranted parent', sessionIds: ['sess-parent'] }),
    ]),
    policy: policy(['read', 'approve']),
    deviceId: 'dev-1',
    emit: (event) => transport.send(event),
    audience: async () => ({ watching: true, ttlMs: 600_000, fixedApproval: true }),
  });
  bridge.attach();
  const result = await cordis.fire('approval/request', {
    agent: { id: 'sess-subagent' }, toolName: 'bash',
  }, () => Promise.resolve('rejected'));
  assert.equal(result, 'rejected');
  assert.equal(transport.sent.some((message) => message.kind === 'interaction.request'), false);
});

test('a workspace the desktop has not granted reports the declined relay', async () => {
  const cordis = fakeCordis();
  const logs: string[] = [];
  const bridge = new InteractionBridge({
    ctx: cordis.ctx,
    workspaceRegistry: fixtureWorkspaceRegistry([
      fixtureWorkspace({ id: 'ws-2', path: '/work/b', title: 'Project B', sessionIds: ['sess-2'] }),
    ]),
    policy: policy(['read', 'approve']),
    deviceId: 'dev-1',
    emit: () => undefined,
    logger: { info: (message) => logs.push(message) },
    audience: async () => true,
  });
  bridge.attach();
  await cordis.fire(
    'approval/request',
    { agent: { id: 'sess-2' }, toolName: 'bash' },
    () => Promise.resolve('rejected'),
  );
  assert.equal(logs.length, 1);
  assert.match(logs[0] ?? '', /reason=desktop-workspace-not-granted/);
  assert.match(logs[0] ?? '', /workspace=ws-2/);
});

test('an idle phone reports why the prompt stayed on the desktop', async () => {
  const logs: string[] = [];
  const { cordis, state, transport } = build(['read', 'approve'], { watching: false, logs });
  const result = await cordis.fire('approval/request', approvalRequest(), () => Promise.resolve('rejected'));
  assert.equal(result, 'rejected');
  assert.equal(state.audienceCalls, 1);
  assert.equal(transport.sent.length, 0);
  assert.equal(logs.length, 1);
  assert.match(logs[0] ?? '', /reason=no-authorized-phone/);
  assert.match(logs[0] ?? '', /tool=bash/);
});

test('desktop directly decides while phone remains eligible; late phone decision cannot overwrite it', async () => {
  const { bridge, cordis, transport } = build();
  let nativePrompt = 0;
  const result = cordis.fire('approval/request', approvalRequest(), () => {
    nativePrompt += 1;
    return Promise.resolve('rejected');
  }) as Promise<string>;
  await tick();
  const pending = bridge.pendingForDesktop()[0];
  assert.ok(pending);
  assert.equal(pending.reason, 'Restart Chrome');
  assert.deepEqual(bridge.decideOnDesktop({ interactionId: pending.interactionId, kind: 'approval', decision: 'allow-once' }), {
    accepted: true, interactionId: pending.interactionId,
  });
  assert.equal(await result, 'allowed-once');
  assert.equal(nativePrompt, 0);
  assert.equal(transport.sent.find((event) => event.kind === 'interaction.resolved')?.data?.resolution, 'desktop');
  assert.throws(() => bridge.respond({ interactionId: pending.interactionId, kind: 'approval', decision: 'reject' }), /no longer pending/);
});

test('phone wins over desktop direct decision without opening native prompt', async () => {
  const { bridge, cordis } = build();
  let nativePrompt = 0;
  const result = cordis.fire('approval/request', approvalRequest(), () => {
    nativePrompt += 1;
    return Promise.resolve('rejected');
  }) as Promise<string>;
  await tick();
  const interactionId = String(bridge.pendingForDesktop()[0]?.interactionId);
  bridge.respond({ interactionId, kind: 'approval', decision: 'reject' });
  assert.throws(() => bridge.decideOnDesktop({ interactionId, kind: 'approval', decision: 'allow-once' }), /no longer pending/);
  assert.equal(await result, 'rejected');
  assert.equal(nativePrompt, 0);
});

test('desktop question answer reuses selection validation and closes phone copy', async () => {
  const { bridge, cordis, transport } = build();
  const result = cordis.fire('user-questions/request', {
    agent: { id: 'sess-1' }, questions: [{ id: 'q', question: 'Choose?', options: [{ label: 'A' }, { label: 'B' }], multiSelect: true }],
  }, () => Promise.resolve({ answers: [] })) as Promise<{ answers: { id: string; selected: string[]; custom?: string }[] }>;
  await tick();
  const pending = bridge.pendingForDesktop()[0];
  assert.equal(pending?.questions?.[0]?.question, 'Choose?');
  assert.ok(pending);
  assert.throws(() => bridge.decideOnDesktop({ interactionId: pending.interactionId, kind: 'question', answers: [{ id: 'q', selected: ['X'] }] }), /not offered/);
  bridge.decideOnDesktop({ interactionId: pending.interactionId, kind: 'question', answers: [{ id: 'q', selected: ['A', 'B'], custom: 'detail' }] });
  assert.deepEqual(await result, { answers: [{ id: 'q', selected: ['A', 'B'], custom: 'detail' }] });
  assert.equal(transport.sent.find((event) => event.kind === 'interaction.resolved')?.data?.resolution, 'desktop');
});

test('a relayed prompt logs nothing because the phone owns it', async () => {
  const logs: string[] = [];
  const { cordis, transport } = build(['read', 'approve'], { logs });
  void cordis.fire('approval/request', approvalRequest(), () => new Promise(() => undefined));
  await tick();
  assert.equal(logs.length, 0);
  assert.ok(transport.sent.some((message) => message.kind === 'interaction.request'));
});

test('dispose hands pending approvals back to desktop once and invalidates phone answers', async () => {
  const { bridge, cordis, transport } = build();
  let nextCalls = 0;
  let releaseNext!: (value: string) => void;
  const nextPromise = new Promise<string>((resolve) => { releaseNext = resolve; });
  const result = cordis.fire('approval/request', approvalRequest(), () => {
    nextCalls += 1;
    assert.equal(transport.sent.at(-1)?.data?.resolution, 'desktop');
    return nextPromise;
  }) as Promise<string>;
  await tick();
  const interactionId = String(bridge.pendingForDesktop()[0]?.interactionId);
  assert.ok(interactionId);

  bridge.dispose();
  bridge.dispose();
  bridge.handoffAllToDesktop();
  assert.equal(bridge.takeover(interactionId), false);
  assert.equal(cordis.registered('approval/request'), 0);
  assert.deepEqual(bridge.pendingForDesktop(), []);
  assert.throws(() => bridge.respond({ interactionId, kind: 'approval', decision: 'allow-once' }), /no longer pending/);

  await tick();
  assert.equal(nextCalls, 1);
  releaseNext('rejected');
  assert.equal(await result, 'rejected');
  const resolutions = transport.sent.filter((message) => message.kind === 'interaction.resolved')
    .map((message) => message.data?.resolution);
  assert.deepEqual(resolutions, ['desktop']);
});

test('dispose hands pending questions back to desktop without cancelling or double next', async () => {
  const { bridge, cordis, transport } = build();
  let nextCalls = 0;
  let releaseNext!: (value: { answers: { id: string; selected: string[] }[] }) => void;
  const nextPromise = new Promise<{ answers: { id: string; selected: string[] }[] }>((resolve) => {
    releaseNext = resolve;
  });
  const result = cordis.fire('user-questions/request', {
    agent: { id: 'sess-1' },
    questions: [{ id: 'q1', question: 'Pick?', options: [{ label: 'A' }, { label: 'B' }] }],
  }, () => {
    nextCalls += 1;
    assert.equal(transport.sent.at(-1)?.data?.resolution, 'desktop');
    return nextPromise;
  }) as Promise<{ answers: { id: string; selected: string[] }[] }>;
  await tick();
  const interactionId = String(bridge.pendingForDesktop()[0]?.interactionId);
  assert.ok(interactionId);

  bridge.dispose();
  bridge.dispose();
  assert.equal(cordis.registered('user-questions/request'), 0);
  assert.deepEqual(bridge.pendingForDesktop(), []);
  assert.throws(() => bridge.respond({
    interactionId, kind: 'question', answers: [{ id: 'q1', selected: ['B'] }],
  }), /no longer pending/);

  await tick();
  assert.equal(nextCalls, 1);
  const desktopAnswer = { answers: [{ id: 'q1', selected: ['A'] }] };
  releaseNext(desktopAnswer);
  assert.deepEqual(await result, desktopAnswer);
  const resolutions = transport.sent.filter((message) => message.kind === 'interaction.resolved')
    .map((message) => message.data?.resolution);
  assert.deepEqual(resolutions, ['desktop']);
});

test('dispose leaves already-settled phone decisions untouched', async () => {
  const { bridge, cordis, transport } = build();
  let nextCalls = 0;
  const result = cordis.fire('approval/request', approvalRequest(), () => {
    nextCalls += 1;
    return Promise.resolve('rejected');
  }) as Promise<string>;
  await tick();
  const interactionId = String(bridge.pendingForDesktop()[0]?.interactionId);
  bridge.respond({ interactionId, kind: 'approval', decision: 'allow-once' });
  bridge.dispose();
  assert.equal(await result, 'allowed-once');
  assert.equal(nextCalls, 0);
  assert.deepEqual(transport.sent.filter((message) => message.kind === 'interaction.resolved')
    .map((message) => message.data?.resolution), ['remote']);
});

function questionRequest(questions: unknown[]) {
  return { agent: { id: 'sess-1' }, questions };
}

test('DSH 0.4.1 timed questions stay on the desktop', async () => {
  const { bridge, cordis, transport, state, logs } = build();
  const desktopAnswer = { answers: [{ id: 'q1', selected: [] }] };
  let nextCalls = 0;
  const request = { ...questionRequest([{ id: 'q1', question: 'Pick?' }]), timeout: { id: 'qt-1' } };
  const result = await cordis.fire('user-questions/request', request, () => {
    nextCalls += 1;
    return Promise.resolve(desktopAnswer);
  });
  assert.deepEqual(result, desktopAnswer);
  assert.equal(nextCalls, 1);
  assert.equal(state.audienceCalls, 0);
  assert.deepEqual(bridge.pendingForDesktop(), []);
  assert.equal(transport.sent.some((message) => message.kind === 'interaction.request'), false);
  assert.ok(logs.some((line) => line.includes('unsupported-question-shape')));
});

test('Host unloading during attach keeps the desktop chain without throwing', () => {
  const logs: string[] = [];
  const bridge = new InteractionBridge({
    ctx: { on: () => { throw new Error('fiber is not live'); } },
    workspaceRegistry: registry,
    policy: policy(),
    deviceId: 'dev-1',
    emit: () => undefined,
    logger: { info: (message) => logs.push(message) },
  });
  assert.doesNotThrow(() => bridge.attach());
  assert.deepEqual(bridge.pendingForDesktop(), []);
  assert.ok(logs.some((line) => line.includes('interaction listeners unavailable')));
});

async function expectQuestionOnDesktop(label: string, questions: unknown[]) {
  await test(label, async () => {
    const { bridge, cordis, transport, state } = build();
    let nextCalls = 0;
    const desktopAnswer = { answers: questions.map((q, index) => ({
      id: String((q as { id?: unknown })?.id ?? index), selected: [],
    })) };
    const result = await cordis.fire('user-questions/request', questionRequest(questions), () => {
      nextCalls += 1;
      return Promise.resolve(desktopAnswer);
    });
    assert.deepEqual(result, desktopAnswer);
    assert.equal(nextCalls, 1);
    assert.equal(state.audienceCalls, 0);
    assert.deepEqual(bridge.pendingForDesktop(), []);
    assert.equal(transport.sent.some((message) => message.kind === 'interaction.request'), false);
  });
}

test('question batches that exceed relay bounds or alter ids/labels stay on the desktop', async () => {
  const manyQuestions = Array.from({ length: 9 }, (_, index) => ({ id: `q${index}`, question: 'Pick?' }));
  await expectQuestionOnDesktop('more than 8 questions', manyQuestions);
  await expectQuestionOnDesktop('more than 16 options', [{
    id: 'q1', question: 'Pick?', options: Array.from({ length: 17 }, (_, index) => ({ label: `opt-${index}` })),
  }]);
  await expectQuestionOnDesktop('newline id', [{ id: 'q\n1', question: 'Pick?' }]);
  await expectQuestionOnDesktop('padded id', [{ id: ' q1 ', question: 'Pick?' }]);
  await expectQuestionOnDesktop('overlong id', [{ id: 'x'.repeat(257), question: 'Pick?' }]);
  await expectQuestionOnDesktop('duplicate question ids', [
    { id: 'q1', question: 'First?' }, { id: 'q1', question: 'Second?' },
  ]);
  await expectQuestionOnDesktop('newline option label', [{
    id: 'q1', question: 'Pick?', options: [{ label: 'Allow\nalways' }, { label: 'Deny' }],
  }]);
  await expectQuestionOnDesktop('overlong option label', [{
    id: 'q1', question: 'Pick?', options: [{ label: 'a'.repeat(513) }, { label: 'Deny' }],
  }]);
  await expectQuestionOnDesktop('overlong question', [{ id: 'q1', question: 'q'.repeat(4097) }]);
  await expectQuestionOnDesktop('overlong detail', [{ id: 'q1', question: 'Pick?', detail: 'd'.repeat(4097) }]);
});

test('long plan-review detail is never truncated on the phone and stays on the desktop', async () => {
  const longPlan = `# Plan\n\n${'- step with details\n'.repeat(400)}`;
  assert.ok(longPlan.length > 4096);
  await expectQuestionOnDesktop('long plan-review detail', [{
    id: 'plan-review',
    header: 'Plan review',
    question: 'Approve this plan and leave plan mode?',
    detail: longPlan,
    options: [{ label: 'Approve' }, { label: 'Keep planning' }],
    intent: { kind: 'plan-review', approve: 'Approve', callId: 'call-1' },
  }]);
});

const fixedApprovalQuestion = () => ({
  id: 'cua-app-access',
  header: '应用权限',
  question: 'Allow computer use to control Chrome?',
  detail: 'Scope detail',
  options: [{ label: 'Allow for this session' }, { label: 'Deny' }, { label: 'Always allow' }, { label: 'Always deny' }],
  intent: {
    kind: 'approval', approve: 'Allow for this session', reject: 'Deny',
    remember: { approve: 'Always allow', reject: 'Always deny', retention: 'Host-only metadata' },
    subject: { name: 'Chrome', icon: 'https://example.test/icon.png' },
    display: { question: { en: 'Allow Chrome?' } },
  },
});

test('fixed approvals relay exact one-shot and persistent actions without Host presentation metadata', async () => {
  const { bridge, cordis, transport, state } = build();
  const result = cordis.fire('user-questions/request', questionRequest([fixedApprovalQuestion()]),
    () => new Promise(() => undefined)) as Promise<{ answers: { id: string; selected: string[] }[] }>;
  await tick();
  assert.equal(state.audienceCalls, 1);
  const request = transport.sent.find((message) => message.kind === 'interaction.request');
  const wireQuestion = (request?.data?.questions as Record<string, unknown>[] | undefined)?.[0];
  assert.ok(wireQuestion);
  assert.equal(wireQuestion.id, 'cua-app-access');
  assert.equal(wireQuestion.header, '应用权限');
  assert.deepEqual(wireQuestion.approval, {
    approve: 'Allow for this session', reject: 'Deny',
    remember: { approve: 'Always allow', reject: 'Always deny' },
  });
  assert.equal('intent' in wireQuestion, false);
  assert.equal('subject' in wireQuestion, false);
  assert.equal('display' in wireQuestion, false);
  assert.equal(bridge.pendingForDesktop()[0]?.questions?.[0]?.intent?.kind, 'approval');

  const interactionId = String(request?.data?.interactionId);
  for (const selected of [[], ['Allow for this session', 'Deny']]) {
    assert.throws(() => bridge.respond({
      interactionId, kind: 'question', answers: [{ id: 'cua-app-access', selected }],
    }), /Fixed approvals require exactly one option/);
  }
  for (const custom of ['custom', '']) {
    assert.throws(() => bridge.respond({
      interactionId, kind: 'question', answers: [{ id: 'cua-app-access', selected: ['Allow for this session'], custom }],
    }), /no custom answer/);
  }
  assert.throws(() => bridge.respond({
    interactionId, kind: 'question', answers: [{ id: 'cua-app-access', selected: ['not-offered'] }],
  }), /not offered/);
  bridge.respond({
    interactionId, kind: 'question', answers: [{ id: 'cua-app-access', selected: ['Always allow'] }],
  });
  assert.deepEqual(await result, { answers: [{ id: 'cua-app-access', selected: ['Always allow'] }] });
  assert.equal(transport.sent.find((message) => message.kind === 'interaction.resolved')?.data?.resolution, 'remote');
});

test('fixed approvals without persistent choices relay their two exact actions', async () => {
  const { bridge, cordis, transport } = build();
  const question = fixedApprovalQuestion();
  const result = cordis.fire('user-questions/request', questionRequest([{
    ...question,
    options: question.options.slice(0, 2),
    intent: { kind: 'approval', approve: 'Allow for this session', reject: 'Deny' },
  }]), () => new Promise(() => undefined)) as Promise<{ answers: { id: string; selected: string[] }[] }>;
  await tick();
  const request = transport.sent.find((message) => message.kind === 'interaction.request');
  const wireQuestion = (request?.data?.questions as Record<string, unknown>[] | undefined)?.[0];
  assert.deepEqual(wireQuestion?.approval, { approve: 'Allow for this session', reject: 'Deny' });
  bridge.respond({
    interactionId: String(request?.data?.interactionId), kind: 'question',
    answers: [{ id: 'cua-app-access', selected: ['Deny'] }],
  });
  assert.deepEqual(await result, { answers: [{ id: 'cua-app-access', selected: ['Deny'] }] });
});

test('fixed approvals require Server capability instead of degrading on an old Server', async () => {
  const logs: string[] = [];
  const { cordis, transport, state } = build(['read', 'approve'], { fixedApproval: false, logs });
  const result = await cordis.fire('user-questions/request', questionRequest([fixedApprovalQuestion()]),
    () => Promise.resolve({ answers: [{ id: 'cua-app-access', selected: ['Deny'] }] }));
  assert.deepEqual(result, { answers: [{ id: 'cua-app-access', selected: ['Deny'] }] });
  assert.equal(state.audienceCalls, 1);
  assert.equal(transport.sent.some((message) => message.kind === 'interaction.request'), false);
  assert.match(logs[0] ?? '', /reason=unsupported-fixed-approval-server/);
});

test('fixed approval answers reject malformed runtime shapes instead of coercing them', async () => {
  const { bridge, cordis, transport } = build();
  const result = cordis.fire('user-questions/request', questionRequest([{
    id: 'yn', question: 'Allow?', detail: 'Scope', options: [{ label: 'Y' }, { label: 'N' }],
    intent: { kind: 'approval', approve: 'Y', reject: 'N' },
  }]), () => new Promise(() => undefined)) as Promise<{ answers: { id: string; selected: string[] }[] }>;
  await tick();
  const interactionId = String(transport.sent.find((message) => message.kind === 'interaction.request')?.data?.interactionId);
  for (const answers of [
    [null],
    [{ id: 'yn', selected: 'Y' }],
    [{ id: 'yn', selected: ['Y'], extra: true }],
    [{ id: 'yn', selected: ['Y'], custom: 1 }],
  ]) {
    assert.throws(() => bridge.respond({ interactionId, kind: 'question', answers } as never), /string selected array/);
  }
  bridge.respond({ interactionId, kind: 'question', answers: [{ id: 'yn', selected: ['Y'] }] });
  assert.deepEqual(await result, { answers: [{ id: 'yn', selected: ['Y'] }] });
});

test('malformed fixed approvals still fail closed to the desktop', async () => {
  await expectQuestionOnDesktop('approval without question id', [{ ...fixedApprovalQuestion(), id: undefined }]);
  await expectQuestionOnDesktop('approval with multiple questions', [fixedApprovalQuestion(), { id: 'other', question: 'Other?' }]);
  await expectQuestionOnDesktop('approval with multiSelect', [{ ...fixedApprovalQuestion(), multiSelect: true }]);
  await expectQuestionOnDesktop('approval without detail', [{ ...fixedApprovalQuestion(), detail: undefined }]);
  await expectQuestionOnDesktop('approval with duplicate actions', [{
    ...fixedApprovalQuestion(),
    intent: { kind: 'approval', approve: 'Deny', reject: 'Deny' },
  }]);
  await expectQuestionOnDesktop('approval with an extra option', [{
    ...fixedApprovalQuestion(),
    intent: { kind: 'approval', approve: 'Allow for this session', reject: 'Deny' },
  }]);
  await expectQuestionOnDesktop('null approval intent', [{ ...fixedApprovalQuestion(), intent: null }]);
  await expectQuestionOnDesktop('null approval remember', [{
    ...fixedApprovalQuestion(),
    intent: { kind: 'approval', approve: 'Allow for this session', reject: 'Deny', remember: null },
  }]);
  await expectQuestionOnDesktop('approval with a NUL action label', [{
    ...fixedApprovalQuestion(),
    options: [{ label: 'Al\0low' }, { label: 'Deny' }],
    intent: { kind: 'approval', approve: 'Al\0low', reject: 'Deny' },
  }]);

  const { cordis, transport, state } = build();
  const request = { ...questionRequest([fixedApprovalQuestion()]), wait: { callId: 'timed-call' } };
  assert.deepEqual(await cordis.fire('user-questions/request', request,
    () => Promise.resolve({ answers: [] })), { answers: [] });
  assert.equal(state.audienceCalls, 0);
  assert.equal(transport.sent.some((message) => message.kind === 'interaction.request'), false);
});

test('bounded questions with multiline detail relay verbatim and round-trip exact id and labels', async () => {
  const { bridge, cordis, transport } = build();
  const detail = '# Plan\n\n1. Keep newline\n2. Do not truncate';
  const question = 'Approve this plan\nand continue?';
  const result = cordis.fire('user-questions/request', questionRequest([{
    id: 'plan-review',
    header: 'Plan review',
    question,
    detail,
    options: [{ label: 'Approve', description: 'Leave plan mode' }, { label: 'Keep planning' }],
    intent: { kind: 'plan-review', approve: 'Approve' },
  }]), () => Promise.resolve({ answers: [] })) as Promise<{ answers: { id: string; selected: string[] }[] }>;
  await tick();
  const request = transport.sent.find((message) => message.kind === 'interaction.request');
  assert.ok(request?.data);
  const wireQuestions = request.data.questions as Record<string, unknown>[];
  assert.equal(wireQuestions.length, 1);
  assert.equal(wireQuestions[0]?.id, 'plan-review');
  assert.equal(wireQuestions[0]?.question, question);
  assert.equal(wireQuestions[0]?.detail, detail);
  assert.equal('intent' in (wireQuestions[0] ?? {}), false);

  const interactionId = String(request.data.interactionId);
  bridge.respond({
    interactionId, kind: 'question', answers: [{ id: 'plan-review', selected: ['Approve'] }],
  });
  assert.deepEqual(await result, { answers: [{ id: 'plan-review', selected: ['Approve'] }] });
});

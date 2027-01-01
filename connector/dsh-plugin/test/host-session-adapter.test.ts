import assert from 'node:assert/strict';
import test from 'node:test';
import { HostSessionAdapter } from '../src/lib/host-session-adapter.js';
import { attachmentID } from '../src/lib/attachment-extract.js';
import type { AttachmentWiring, HostSessionAdapterOptions, PromptAttachmentAdmitterWiring } from '../src/lib/host-session-adapter.js';
import { GeneratedExpertPresentation } from '../src/lib/generated-expert-presentation.js';
import { WorkspacePolicy } from '../src/lib/workspace-policy.js';
import type {
  LlmRuntime,
  SessionController,
  SessionCreateRequest,
  SessionFollowRequest,
  SessionListRequest,
  SessionPageRequest,
  SessionPromptRequest,
  SessionSummary,
  WorkspaceRegistry,
} from '../src/host-api.js';
import { fixtureWorkspace, fixtureWorkspaceRegistry } from './workspace-fixture.js';
import type { FixtureWorkspace } from './workspace-fixture.js';

const summaries: SessionSummary[] = [
  {
    sessionId: 's1', updatedAt: 1_000, running: true, blank: false, agentAvailable: true,
    projections: { kind: 'cached', asOfSeq: 99, values: { title: 'Authorized session' } },
  },
  { sessionId: 's2', updatedAt: 2_000, running: false, blank: false, agentAvailable: true },
];

type PromptCall = ['prompt', SessionPromptRequest, AbortSignal];
type ControllerCall =
  | ['list', SessionListRequest, AbortSignal]
  | ['create', SessionCreateRequest]
  | ['events', SessionPageRequest, AbortSignal]
  | PromptCall
  | ['cancel', { readonly sessionId: string }]
  | ['follow', SessionFollowRequest, AbortSignal];

type EmittedEvent = Record<string, unknown>;

interface SetupOverrides {
  readonly controller?: Partial<SessionController>;
  readonly llm?: LlmRuntime;
  readonly attachments?: AttachmentWiring;
  readonly promptAttachments?: PromptAttachmentAdmitterWiring;
  readonly expertDisplay?: HostSessionAdapterOptions['expertDisplay'];
  readonly generatedExperts?: HostSessionAdapterOptions['generatedExperts'];
}

function asRecord(value: unknown): Record<string, unknown> {
  assert.ok(value !== null && typeof value === 'object' && !Array.isArray(value));
  return value as Record<string, unknown>;
}

function eventAt(emitted: readonly EmittedEvent[], index: number): EmittedEvent {
  const event = emitted[index];
  assert.ok(event);
  return event;
}

function setup(overrides: SetupOverrides = {}) {
  const emitted: EmittedEvent[] = [];
  const calls: ControllerCall[] = [];
  const controller: SessionController = {
    async list(request, signal) { calls.push(['list', request, signal]); return { items: summaries }; },
    async create(request) { calls.push(['create', request]); return { sessionId: 's3' }; },
    async events(request, signal) {
      calls.push(['events', request, signal]);
      return { cursor: 1, records: [{ type: 'event', event: { type: 'turn/end', seq: 1, time: 1_000, data: {} } }], hasMore: false };
    },
    async prompt(request, signal) { calls.push(['prompt', request, signal]); return { accepted: true }; },
    async projections() { return { kind: 'sequenced' as const, asOfSeq: 1, values: {} }; },
    async resolveAgent(sessionId) { return { agent: { id: sessionId, model: { select() {} } } }; },
    cancel(request) { calls.push(['cancel', request]); return { accepted: true }; },
    follow(request, signal) {
      calls.push(['follow', request, signal]);
      return (async function* () {
        yield {
          type: 'snapshot', header: { id: 's1', createdAt: 500, version: 1, isSeeded: false },
          cursor: 1,
          records: [{ type: 'event', event: { type: 'session/created', seq: 1, time: 500, data: {} } }],
          hasMore: false, projections: { asOfSeq: 1, values: {} },
        };
        yield { type: 'event', event: { type: 'turn/end', seq: 2, time: 2_000, data: { status: 'done' } } };
        yield { type: 'assistant-stream', frame: { type: 'chunk', attemptId: 'a1', revision: 1, index: 0, chunk: { type: 'text-delta', text: 'ok' } } };
      }());
    },
    ...overrides.controller,
  };
  const workspaces: [FixtureWorkspace, FixtureWorkspace] = [
    fixtureWorkspace({ id: 'ws-a', path: '/work/a', title: 'A', sessionIds: ['s1'] }),
    fixtureWorkspace({ id: 'ws-b', path: '/work/b', title: 'B', sessionIds: ['s2'] }),
  ];
  const workspaceRegistry: WorkspaceRegistry = fixtureWorkspaceRegistry(workspaces);
  const policy = new WorkspacePolicy({
    workspaces: [{ id: 'ws-a', name: 'A', path: '/work/a' }],
    scopes: ['read', 'prompt', 'cancel'],
  });
  const llm: LlmRuntime = overrides.llm ?? {
    listProviders: () => [{ id: 'deepseek' }],
    async listModels(provider) { return [{ provider, id: 'deepseek-chat' }]; },
    async resolveCallConfig(selection) { return selection; },
  };
  const adapter = new HostSessionAdapter({
    controller,
    modelController: {
      async catalog() {
        return { default: { provider: 'deepseek', model: 'deepseek-chat' }, routableProviders: [], groups: [], failures: [] };
      },
    },
    llm, workspaceRegistry, policy, deviceId: 'dev-1', emit: (event) => emitted.push(event),
    logger: { warn() {} },
    ...(overrides.attachments ? { attachments: overrides.attachments } : {}),
    ...(overrides.promptAttachments ? { promptAttachments: overrides.promptAttachments } : {}),
    ...(overrides.expertDisplay ? { expertDisplay: overrides.expertDisplay } : {}),
    ...(overrides.generatedExperts ? { generatedExperts: overrides.generatedExperts } : {}),
  });
  return { adapter, emitted, calls, controller, workspaces };
}

const unusedAttachmentWiring: AttachmentWiring = {
  async readBytes() { throw new Error('not used by transcript projection'); },
  async upload() { throw new Error('not used by transcript projection'); },
};

test('list derives workspace ownership from workspaceRegistry and filters grants', async () => {
  const { adapter } = setup();
  const result = await adapter.list({}, { signal: new AbortController().signal });
  assert.equal(result.sessions.length, 1);
  assert.deepEqual(result.sessions[0], {
    id: 's1', sessionId: 's1', workspaceId: 'ws-a', title: 'Authorized session', status: 'running',
    updatedAt: '1970-01-01T00:00:01.000Z', agentAvailable: true, blank: false, formatStatus: 'current',
  });
});

test('list sends only the supported cursor and filters workspace ownership locally', async () => {
  const { adapter, calls } = setup();
  const signal = new AbortController().signal;
  const result = await adapter.list({ workspaceIds: ['ws-a', 'ws-b'] }, { signal });
  assert.deepEqual(result.sessions.map((session) => session.sessionId), ['s1']);
  assert.deepEqual(calls.find(([method]) => method === 'list'), ['list', { cursor: undefined }, signal]);

  const previous = calls.length;
  assert.deepEqual(await adapter.list({ workspaceIds: ['ws-b'] }, { signal }), { sessions: [] });
  assert.equal(calls.length, previous, 'a disjoint user policy must not invoke global Host list');
  assert.deepEqual(await adapter.list({ workspaceIds: [] }, { signal }), { sessions: [] });
  assert.equal(calls.length, previous);
});

test('list rejects malformed workspace filters before any Host read', async () => {
  const { adapter, calls } = setup();
  await assert.rejects(adapter.list({ workspaceIds: [null] as unknown as string[] }, { signal: new AbortController().signal }), { code: 'invalid_request' });
  assert.equal(calls.some(([method]) => method === 'list'), false);
});

test('prompt cannot use an allowed workspaceId to target another workspace session', async () => {
  const { adapter, calls } = setup();
  await assert.rejects(adapter.prompt({
    sessionId: 's2', workspaceId: 'ws-a', content: [{ type: 'text', text: 'run' }],
  }, { signal: new AbortController().signal, requestId: 'req-1' }), { code: 'workspace_forbidden' });
  assert.equal(calls.some(([method]) => method === 'prompt'), false);
});

test('prompt preserves DSH request semantics and AbortSignal', async () => {
  const { adapter, calls } = setup();
  const signal = new AbortController().signal;
  assert.deepEqual(await adapter.prompt({
    sessionId: 's1', workspaceId: 'ws-a', mode: 'steer', content: [{ type: 'text', text: 'Continue' }],
  }, { signal, requestId: 'req-2' }), {
    accepted: true, sessionId: 's1', requestId: 'req-2', status: 'accepted',
  });
  const prompt = calls.find((call): call is PromptCall => call[0] === 'prompt');
  assert.ok(prompt);
  assert.equal(prompt[1].requestId, 'req-2');
  assert.equal(prompt[1].mode, 'steer');
  assert.equal(prompt[2], signal);
});

test('attachment-only prompts complete download, Host staging and controller admission', async () => {
  const downloaded: string[] = [];
  const { adapter, calls } = setup({
    promptAttachments: {
      uploads: {
        async uploadImageStream({ name, mediaType }) {
          assert.equal(name, '拍摄.png');
          assert.equal(mediaType, 'image/png');
          return { receiptId: 'receipt-image' };
        },
        async uploadStream({ name }) {
          assert.equal(name, 'notes.txt');
          return { receiptId: 'receipt-file' };
        },
      },
      downloads: async ({ attachmentId }) => {
        downloaded.push(attachmentId);
        return new TextEncoder().encode(attachmentId);
      },
    },
  });

  await adapter.prompt({
    sessionId: 's1', workspaceId: 'ws-a',
    content: [
      { type: 'image', attachmentId: 'atu_image', name: '拍摄.png', mime: 'image/png' },
      { type: 'file', attachmentId: 'atu_file', name: 'notes.txt', mime: 'text/plain' },
    ],
  }, { signal: new AbortController().signal, requestId: 'req-attachments' });

  assert.deepEqual(downloaded, ['atu_image', 'atu_file']);
  const prompt = calls.find((call): call is PromptCall => call[0] === 'prompt');
  assert.ok(prompt);
  assert.deepEqual(prompt[1].content, [
    { type: 'file', receiptId: 'receipt-image' },
    { type: 'file', receiptId: 'receipt-file' },
  ]);
});

test('create forwards only explicitly selected remote Session presets', async () => {
  const observed: SessionCreateRequest[] = [];
  const { adapter } = setup({
    controller: {
      async create(request) {
        observed.push(request);
        return { sessionId: 's3', agentPreset: request.agentPreset ?? 'desktop-default' };
      },
    },
  });
  assert.deepEqual(await adapter.create({ workspaceId: 'ws-a' }), {
    sessionId: 's3', agentPreset: 'desktop-default', workspaceId: 'ws-a',
  });
  assert.deepEqual(await adapter.create({ workspaceId: 'ws-a', agentPreset: 'standard' }), {
    sessionId: 's3', agentPreset: 'standard', workspaceId: 'ws-a',
  });
  assert.deepEqual(await adapter.create({ workspaceId: 'ws-a', agentPreset: 'ptc' }), {
    sessionId: 's3', agentPreset: 'ptc', workspaceId: 'ws-a',
  });
  assert.deepEqual(observed, [
    { workspaceId: 'ws-a' },
    { workspaceId: 'ws-a', agentPreset: 'standard' },
    { workspaceId: 'ws-a', agentPreset: 'ptc' },
  ]);
});

test('create rejects unsupported remote Session presets without touching Host', async () => {
  const { adapter, calls } = setup();
  // DSH 0.4.1 resolves the retired cordis preset to standard; never create a Session
  // whose echoed mode would differ from the explicit request.
  await assert.rejects(adapter.create({ workspaceId: 'ws-a', agentPreset: 'cordis' }), { code: 'unsupported_parameter' });
  await assert.rejects(adapter.create({ workspaceId: 'ws-a', agentPreset: 'unknown' }), { code: 'unsupported_parameter' });
  await assert.rejects(adapter.create({ workspaceId: 'ws-a', agentPreset: '' }), { code: 'unsupported_parameter' });
  assert.equal(calls.some(([method]) => method === 'create'), false);
});

test('create rejects arbitrary cwd even inside an authorized workspace', async () => {
  const { adapter, calls } = setup();
  await assert.rejects(adapter.create({ workspaceId: 'ws-a', cwd: '/tmp' }), { code: 'unsupported_parameter' });
  assert.equal(calls.some(([method]) => method === 'create'), false);
});

test('follow stamps session identity and separates durable and ephemeral frames', async () => {
  const { adapter, emitted } = setup();
  const result = await adapter.follow({ sessionId: 's1', workspaceId: 'ws-a', cursor: 1 });
  assert.equal(result.accepted, true);
  assert.equal(result.sessionId, 's1');
  assert.equal(result.requestedCursor, 1);
  assert.equal(result.recovery, 'latest_snapshot');
  assert.equal(typeof result.followId, 'string');
  for (let i = 0; i < 20 && emitted.length < 3; i += 1) await new Promise(setImmediate);
  assert.equal(emitted.length, 3);
  const snapshot = eventAt(emitted, 0);
  const sessionEvent = eventAt(emitted, 1);
  const assistantEvent = eventAt(emitted, 2);
  assert.equal(snapshot.kind, 'session.snapshot');
  const snapshotData = asRecord(snapshot.data);
  const records = snapshotData.records;
  assert.ok(Array.isArray(records));
  const firstRecord = asRecord(records[0]);
  const wireEvent = asRecord(firstRecord.event);
  assert.equal(wireEvent.sessionId, 's1');
  assert.equal(sessionEvent.kind, 'session.event');
  assert.equal(sessionEvent.sessionId, 's1');
  assert.equal(sessionEvent.seq, 2);
  assert.equal(sessionEvent.occurredAt, '1970-01-01T00:00:02.000Z');
  assert.equal(assistantEvent.kind, 'assistant.stream');
  assert.equal('seq' in assistantEvent, false);
  assert.equal(asRecord(assistantEvent.data).phase, 'delta');
  assert.equal(asRecord(assistantEvent.data).text, 'ok');
});

test('compact follow omits the bulky opening snapshot payload', async () => {
  const { adapter, emitted } = setup();
  await adapter.follow({ sessionId: 's1', workspaceId: 'ws-a', compact: true });
  for (let i = 0; i < 20 && emitted.length < 1; i += 1) await new Promise(setImmediate);
  const snapshot = eventAt(emitted, 0);
  assert.equal(snapshot.kind, 'session.snapshot');
  const data = asRecord(snapshot.data);
  assert.equal(data.compact, true);
  assert.equal('records' in data, false);
  assert.equal('projections' in data, false);
  adapter.dispose();
});

test('live and snapshot user messages never expose durable attachment refs', async () => {
  const durableRef = `sha256:${'d'.repeat(64)}`;
  const attachmentBlock = {
    type: 'image',
    attachment: { attachmentId: durableRef, mediaType: 'image/png', bytes: 3, width: 10, height: 10 },
  };
  const { adapter, emitted } = setup({
    controller: {
      follow() {
        return (async function* () {
          yield {
            type: 'snapshot', header: { id: 's1', createdAt: 500, version: 1, isSeeded: false }, cursor: 1,
            records: [{ type: 'event' as const, event: {
              type: 'user/message', seq: 1, time: 1_000,
              data: { id: 'snapshot-user', content: [{ type: 'text', text: 'snapshot' }, attachmentBlock] },
            } }],
            hasMore: false, projections: { asOfSeq: 1, values: {} },
          };
          yield { type: 'event', event: {
            type: 'user/message', seq: 2, time: 2_000,
            data: { id: 'live-user', content: [attachmentBlock] },
          } };
        }());
      },
    },
  });
  await adapter.follow({ sessionId: 's1', workspaceId: 'ws-a' });
  for (let i = 0; i < 20 && emitted.length < 2; i += 1) await new Promise(setImmediate);

  assert.equal(emitted.length, 2);
  assert.equal(JSON.stringify(emitted).includes(durableRef), false);
  const live = asRecord(asRecord(eventAt(emitted, 1).data).payload);
  assert.deepEqual(live.content, []);
  adapter.dispose();
});

test('detaching a session revokes its old workspace authorization', async () => {
  const { adapter, calls, workspaces } = setup();
  await adapter.page({ sessionId: 's1' }, { signal: new AbortController().signal });
  workspaces[0].sessionIds = [];
  await assert.rejects(adapter.prompt({
    sessionId: 's1', content: [{ type: 'text', text: 'must not run' }],
  }, { signal: new AbortController().signal, requestId: 'req-detached' }), { code: 'workspace_forbidden' });
  assert.equal(calls.some(([method]) => method === 'prompt'), false);
});

test('moving a session to an unauthorized workspace revokes an active follow', async () => {
  let release: (() => void) | undefined;
  const waiting = new Promise<void>((resolve) => { release = resolve; });
  const { adapter, emitted, workspaces } = setup({
    controller: {
      follow() {
        return (async function* () {
          yield {
            type: 'snapshot', header: { id: 's1', createdAt: 500, version: 1, isSeeded: false },
            cursor: 1, records: [], hasMore: false, projections: { asOfSeq: 1, values: {} },
          };
          await waiting;
          yield { type: 'event', event: { type: 'turn/end', seq: 2, time: 2_000, data: {} } };
        }());
      },
    },
  });
  await adapter.follow({ sessionId: 's1', followId: 'follow-old' });
  for (let i = 0; i < 20 && emitted.length < 1; i += 1) await new Promise(setImmediate);
  assert.equal(eventAt(emitted, 0).kind, 'session.snapshot');
  workspaces[0].sessionIds = [];
  workspaces[1].sessionIds.push('s1');
  assert.ok(release);
  release();
  for (let i = 0; i < 20 && emitted.length < 2; i += 1) await new Promise(setImmediate);
  assert.equal(emitted.length, 2);
  const error = eventAt(emitted, 1);
  assert.equal(error.kind, 'connector.error');
  assert.equal(asRecord(error.data).code, 'workspace_forbidden');
});

test('opt-in list pages the complete authorized Host snapshot without recomputing it', async () => {
  const summaries = Array.from({ length: 420 }, (_, index): SessionSummary => ({
    sessionId: `s${index}`, updatedAt: index * 1000, running: false, blank: false, agentAvailable: true,
    projections: { kind: 'cached', asOfSeq: index, values: { title: `Title ${index} ${'a'.repeat(100)}` } },
  }));
  let listCalls = 0;
  const { adapter, workspaces } = setup({ controller: { async list() { listCalls++; return { items: summaries }; } } });
  workspaces[0].sessionIds = summaries.map((summary) => summary.sessionId);
  workspaces[1].sessionIds = [];
  const all: string[] = [];
  let page = await adapter.list({ pageBytes: 12_000, workspaceIds: ['ws-a'] }, { signal: new AbortController().signal, requestId: 'req_1' });
  for (let index = 0; index < 32; index++) {
    assert.ok(Buffer.byteLength(JSON.stringify({ v: 1, type: 'result', requestId: 'req_2', result: page })) <= 12_000);
    all.push(...page.sessions.map((summary) => summary.sessionId));
    if (!page.nextCursor) break;
    page = await adapter.list({ pageBytes: 12_000, workspaceIds: ['ws-a'], pageCursor: page.nextCursor },
      { signal: new AbortController().signal, requestId: 'req_2' });
  }
  assert.deepEqual(all, summaries.map((summary) => summary.sessionId));
  assert.equal(listCalls, 1);
  adapter.dispose();
});

test('list cursor rejects changed real Session ownership before exposing a page', async () => {
  const summaries = Array.from({ length: 150 }, (_, index): SessionSummary => ({
    sessionId: `s${index}`, updatedAt: index * 1000, running: false, blank: false, agentAvailable: true,
    projections: { kind: 'cached', asOfSeq: index, values: { title: 'A'.repeat(80) } },
  }));
  const { adapter, workspaces } = setup({ controller: { async list() { return { items: summaries }; } } });
  workspaces[0].sessionIds = summaries.map((summary) => summary.sessionId);
  const page = await adapter.list({ pageBytes: 8_000 }, { signal: new AbortController().signal, requestId: 'req_1' });
  assert.ok(page.nextCursor);
  workspaces[0].sessionIds.pop();
  await assert.rejects(adapter.list({ pageBytes: 8_000, pageCursor: page.nextCursor },
    { signal: new AbortController().signal, requestId: 'req_2' }), { code: 'workspace_forbidden' });
  adapter.dispose();
});

test('list workspaceId filters the requested authorized subset', async () => {
  const { adapter, workspaces } = setup();
  workspaces[0].sessionIds.push('s2');
  const result = await adapter.list({ workspaceId: 'ws-b' }, { signal: new AbortController().signal });
  assert.deepEqual(result.sessions, []);
});

test('invalid follow cursors fail instead of becoming a null requestedCursor', async () => {
  const { adapter } = setup();
  await assert.rejects(adapter.follow({ sessionId: 's1', cursor: 'not-a-number' }), { code: 'invalid_request' });
});

test('transcript adds optional expert labels only to a leading command and preserves raw text', async () => {
  const command = `/dshc-expert-quality-mentor-${'a'.repeat(12)}`;
  const expertDisplay = new GeneratedExpertPresentation({
    async presentation() { return { displayName: '质量导师', revision: 'b'.repeat(64) }; },
    subscribe() { return () => {}; },
  });
  const records = [
    { type: 'event' as const, event: { type: 'user/message', seq: 1, time: 1_000, data: { content: [{ type: 'text', text: `${command} 请审阅` }] } } },
    { type: 'event' as const, event: { type: 'user/message', seq: 2, time: 2_000, data: { content: [{ type: 'text', text: `正文 ${command}` }] } } },
    { type: 'event' as const, event: { type: 'user/message', seq: 3, time: 3_000, data: { content: [{ type: 'text', text: '/dshc-expert-invalid 正文' }] } } },
  ];
  const { adapter } = setup({
    expertDisplay,
    controller: { async events() { return { cursor: 3, records, hasMore: false }; } },
  });
  const result = await adapter.transcript({ sessionId: 's1', workspaceId: 'ws-a' }, { signal: new AbortController().signal });
  assert.equal(result.messages[0]?.text, `${command} 请审阅`);
  assert.deepEqual(result.messages[0]?.expert, {
    command, status: 'updated', displayName: '质量导师',
  });
  assert.equal(result.messages[1]?.expert, undefined);
  assert.equal(result.messages[2]?.expert, undefined);
  expertDisplay.dispose();
});

test('transcript keeps conversation text and folds tool calls into steps', async () => {
  const records = [
    { type: 'event' as const, event: { type: 'user/message', seq: 1, time: 1_000, data: { id: 'u1', role: 'user', content: [{ type: 'text', text: 'hello' }] } } },
    { type: 'event' as const, event: { type: 'turn/start', seq: 2, time: 1_500, data: { turn: 1 } } },
    { type: 'event' as const, event: { type: 'assistant/message', seq: 3, time: 2_000, data: { message: { id: 'a1', content: [{ type: 'reasoning', text: 'private chain of thought' }, { type: 'text', text: 'hi there' }] } } } },
    { type: 'event' as const, event: { type: 'tool/call', seq: 4, time: 3_000, data: { callId: 'c1', name: 'bash', arguments: '{"command":"ls"}' } } },
    { type: 'event' as const, event: { type: 'tool/result', seq: 5, time: 4_000, data: { message: { toolCallId: 'c1', content: [{ type: 'text', text: 'file.txt' }], isError: false } } } },
    { type: 'event' as const, event: { type: 'turn/end', seq: 6, time: 5_000, data: { reason: 'completed' } } },
  ];
  const throughSeqs: (number | undefined)[] = [];
  const { adapter } = setup({
    controller: {
      async list() {
        return {
          items: [{
            sessionId: 's1',
            updatedAt: 1_000,
            running: false,
            blank: false,
            agentAvailable: true,
            projections: { kind: 'cached', asOfSeq: 99, values: { title: 'Authorized session' } },
          }],
        };
      },
      async events(request) {
        throughSeqs.push(request.throughSeq);
        return { cursor: 6, records, hasMore: true };
      },
    },
  });
  const result = await adapter.transcript(
    { sessionId: 's1', workspaceId: 'ws-a', limit: 20 },
    { signal: new AbortController().signal },
  );
  assert.deepEqual(throughSeqs, [undefined]);
  assert.equal(result.messages.length, 3);
  assert.equal(result.messages[0]?.role, 'user');
  assert.equal(result.messages[0]?.text, 'hello');
  assert.equal(result.messages[1]?.role, 'assistant');
  assert.equal(result.messages[1]?.text, 'hi there');
  assert.equal(result.messages[1]?.turn, 1);
  const step = result.messages[2];
  assert.equal(step?.role, 'tool');
  assert.equal(step?.toolName, 'bash');
  assert.equal(step?.summary, 'ls');
  assert.equal(step?.status, 'ok');
  assert.equal(step?.durationMs, 1_000);
  assert.equal(step?.turn, 1);
  assert.equal(result.active, false);
  assert.equal(result.turnEndSeq, 6);
  assert.equal(result.hasMore, true);
  assert.equal(result.nextCursor, '1');
});

test('tool steps expose a display-safe summary, status and duration', async () => {
  const records = [
    { type: 'event' as const, event: { type: 'turn/start', seq: 1, time: 1_000, data: { turn: 2 } } },
    { type: 'event' as const, event: { type: 'tool/call', seq: 2, time: 2_000, data: { callId: 'c1', name: 'read', arguments: '{"path":"/Users/private/workspace/README.md"}' } } },
    { type: 'event' as const, event: { type: 'tool/result', seq: 3, time: 3_000, data: { message: { toolCallId: 'c1', isError: true } } } },
    { type: 'event' as const, event: { type: 'tool/call', seq: 4, time: 4_000, data: { callId: 'c2', name: 'bash', arguments: '{"command":"pnpm test\\n--workspace server && cat /work/a/README.md"}' } } },
    { type: 'event' as const, event: { type: 'tool/result', seq: 5, time: 5_500, data: { message: { toolCallId: 'c2', isError: false } } } },
    { type: 'event' as const, event: { type: 'tool/call', seq: 6, time: 6_000, data: { callId: 'c3', name: 'bash', arguments: '{"command":"curl -H \\"Authorization: Bearer sk-testSECRET12345\\" https://example.com"}' } } },
    { type: 'event' as const, event: { type: 'tool/result', seq: 7, time: 6_200, data: { message: { toolCallId: 'c3', isError: false } } } },
  ];
  const { adapter } = setup({
    controller: {
      async list() {
        return {
          items: [{
            sessionId: 's1',
            updatedAt: 1_000,
            running: true,
            blank: false,
            agentAvailable: true,
            projections: { kind: 'cached', asOfSeq: 5, values: { title: 'Authorized session' } },
          }],
        };
      },
      async events() {
        return { cursor: records.at(-1)?.event.seq ?? 0, records, hasMore: false };
      },
    },
  });
  const result = await adapter.transcript(
    { sessionId: 's1', workspaceId: 'ws-a', limit: 20 },
    { signal: new AbortController().signal },
  );

  assert.equal(result.messages.length, 3);
  const [failed, succeeded, redacted] = result.messages;
  assert.equal(failed?.toolName, 'read');
  assert.equal(failed?.summary, 'README.md');
  assert.equal(failed?.status, 'error');
  assert.equal(failed?.durationMs, 1_000);
  assert.equal(failed?.turn, 2);
  assert.equal(succeeded?.toolName, 'bash');
  assert.equal(succeeded?.summary, 'pnpm test --workspace server && cat <workspace>/README.md');
  assert.equal(succeeded?.status, 'ok');
  assert.equal(succeeded?.durationMs, 1_500);
  assert.equal(redacted?.summary?.includes('sk-testSECRET12345'), false);
  assert.match(redacted?.summary ?? '', /Bearer \*\*\*/);
});

test('a user message does not inherit the previous turn ordinal', async () => {
  const records = [
    { type: 'event' as const, event: { type: 'turn/start', seq: 1, time: 1_000, data: { turn: 1 } } },
    { type: 'event' as const, event: { type: 'assistant/message', seq: 2, time: 2_000, data: { message: { id: 'a1', content: [{ type: 'text', text: 'first' }] } } } },
    { type: 'event' as const, event: { type: 'turn/end', seq: 3, time: 3_000, data: {} } },
    { type: 'event' as const, event: { type: 'user/message', seq: 4, time: 4_000, data: { id: 'u2', role: 'user', content: [{ type: 'text', text: 'second' }] } } },
    { type: 'event' as const, event: { type: 'turn/start', seq: 5, time: 5_000, data: { turn: 2 } } },
    { type: 'event' as const, event: { type: 'assistant/message', seq: 6, time: 6_000, data: { message: { id: 'a2', content: [{ type: 'text', text: 'answer' }] } } } },
  ];
  const { adapter } = setup({
    controller: {
      async list() {
        return {
          items: [{
            sessionId: 's1',
            updatedAt: 1_000,
            running: true,
            blank: false,
            agentAvailable: true,
            projections: { kind: 'cached', asOfSeq: 6, values: { title: 'Authorized session' } },
          }],
        };
      },
      async events() {
        return { cursor: records.at(-1)?.event.seq ?? 0, records, hasMore: false };
      },
    },
  });
  const result = await adapter.transcript(
    { sessionId: 's1', workspaceId: 'ws-a', limit: 20 },
    { signal: new AbortController().signal },
  );

  assert.deepEqual(
    result.messages.map((message) => ({ role: message.role, turn: message.turn })),
    [
      { role: 'assistant', turn: 1 },
      { role: 'user', turn: undefined },
      { role: 'assistant', turn: 2 },
    ],
  );
});

test('transcript omits injected time, runtime and skill context', async () => {
  const records = [
    {
      type: 'event' as const,
      event: {
        type: 'user/message', seq: 1, time: 1_000,
        data: { content: [{ type: 'text', text: 'Time sampled while preparing turn 1' }], source: { kind: 'time-context' } },
      },
    },
    {
      type: 'event' as const,
      event: {
        type: 'user/message', seq: 2, time: 1_100,
        data: { content: [{ type: 'text', text: 'Current runtime context.' }], source: { kind: 'runtime-context' } },
      },
    },
    {
      type: 'event' as const,
      event: {
        type: 'user/message', seq: 3, time: 1_200,
        data: { content: [{ type: 'text', text: '<system-reminder>skills</system-reminder>' }], source: { kind: 'skill-catalog' } },
      },
    },
    {
      type: 'event' as const,
      event: {
        type: 'user/message', seq: 4, time: 1_300,
        data: { content: [{ type: 'text', text: 'real question' }], source: { kind: 'user' } },
      },
    },
  ];
  const { adapter } = setup({
    controller: {
      async events() { return { cursor: records.at(-1)?.event.seq ?? 0, records, hasMore: false }; },
    },
  });
  const result = await adapter.transcript(
    { sessionId: 's1', workspaceId: 'ws-a' },
    { signal: new AbortController().signal },
  );
  assert.deepEqual(result.messages.map((message) => message.text), ['real question']);
});

test('transcript lets Host events resolve the current cut instead of using a cached list watermark', async () => {
  const throughSeqs: (number | undefined)[] = [];
  const { adapter } = setup({
    controller: {
      async events(request) {
        throughSeqs.push(request.throughSeq);
        return { cursor: 0, records: [], hasMore: false };
      },
    },
  });
  await adapter.transcript(
    { sessionId: 's1', workspaceId: 'ws-a' },
    { signal: new AbortController().signal },
  );
  assert.deepEqual(throughSeqs, [undefined]);
});

test('page leaves the Host cut unresolved and applies the exclusive cursor', async () => {
  const requests: SessionPageRequest[] = [];
  const { adapter } = setup({
    controller: {
      async events(request) {
        requests.push(request);
        return { cursor: 99, records: [], hasMore: true };
      },
    },
  });
  await adapter.page(
    { sessionId: 's1', workspaceId: 'ws-a', cursor: '42', limit: 10 },
    { signal: new AbortController().signal },
  );
  assert.equal(requests.length, 1);
  assert.equal(requests[0]?.throughSeq, undefined);
  assert.equal(requests[0]?.beforeSeq, 42);
  assert.equal(requests[0]?.maxMessages, 10);
});

test('page preserves explicit positive and legacy -1 cuts without replacing them from list projections', async () => {
  const throughSeqs: (number | undefined)[] = [];
  const { adapter } = setup({
    controller: {
      async events(request) {
        throughSeqs.push(request.throughSeq);
        return { cursor: request.throughSeq ?? 0, records: [], hasMore: false };
      },
    },
  });
  for (const throughSeq of [77, -1]) {
    await adapter.page(
      { sessionId: 's1', workspaceId: 'ws-a', throughSeq },
      { signal: new AbortController().signal },
    );
  }
  assert.deepEqual(throughSeqs, [77, -1]);
});

test('transcript reads passive state without scanning the global session list', async () => {
  const stateRequests: string[] = [];
  const { adapter } = setup({
    controller: {
      async list() { throw new Error('global list must not be used by transcript'); },
      async state({ sessionId }) {
        stateRequests.push(sessionId);
        return { queue: null, running: true };
      },
      async events() {
        return {
          cursor: 98,
          records: [{
            type: 'event' as const,
            event: { type: 'user/message', seq: 98, time: 1_000, data: { content: [{ type: 'text', text: 'run' }] } },
          }],
          hasMore: false,
        };
      },
    },
  });
  const result = await adapter.transcript(
    { sessionId: 's1', workspaceId: 'ws-a' },
    { signal: new AbortController().signal },
  );
  assert.deepEqual(stateRequests, ['s1']);
  assert.equal(result.active, true);
});

test('transcript keeps history readable when passive state is unavailable', async () => {
  const { adapter } = setup({
    controller: {
      async list() { throw new Error('global list must not be used by transcript'); },
      async state() { throw new Error('state temporarily unavailable'); },
    },
  });
  const result = await adapter.transcript(
    { sessionId: 's1', workspaceId: 'ws-a' },
    { signal: new AbortController().signal },
  );
  assert.equal(result.active, false);
  assert.equal(result.messages.length, 0);
});

test('transcript rejects a workspace claim that does not own the session', async () => {
  const { adapter } = setup();
  await assert.rejects(
    adapter.transcript({ sessionId: 's1', workspaceId: 'ws-b' }, { signal: new AbortController().signal }),
    { code: 'workspace_mismatch' },
  );
});

test('transcript fails closed instead of using process cwd when the default Environment is missing', async () => {
  const { adapter, workspaces } = setup();
  workspaces[0].defaultEnvironmentId = 'missing';
  await assert.rejects(
    adapter.transcript({ sessionId: 's1', workspaceId: 'ws-a' }, { signal: new AbortController().signal }),
    { code: 'workspace_forbidden' },
  );
});

test('transcript mounts a present delivery on the final assistant message of the same turn', async () => {
  const records = [
    { type: 'event' as const, event: { type: 'turn/start', seq: 1, time: 1_000, data: { turn: 1 } } },
    { type: 'event' as const, event: { type: 'deliverables/presented', seq: 2, time: 2_000, data: { turn: 1, files: [{ path: '/work/a/diagram.png' }] } } },
    { type: 'event' as const, event: { type: 'assistant/message', seq: 3, time: 3_000, data: { message: { id: 'a1', content: [{ type: 'text', text: '![架构图](/work/a/diagram.png)' }] } } } },
    { type: 'event' as const, event: { type: 'turn/end', seq: 4, time: 4_000, data: {} } },
  ];
  const { adapter } = setup({
    attachments: unusedAttachmentWiring,
    controller: { async events() { return { cursor: records.at(-1)?.event.seq ?? 0, records, hasMore: false }; } },
  });

  const result = await adapter.transcript(
    { sessionId: 's1', workspaceId: 'ws-a' },
    { signal: new AbortController().signal },
  );

  assert.equal(result.messages.length, 1);
  assert.equal(result.messages[0]?.id, 'a1');
  assert.equal(result.messages[0]?.delivery, undefined);
  const attachmentId = result.messages[0]?.attachments?.[0]?.attachmentId;
  assert.equal(result.messages[0]?.attachments?.[0]?.name, 'diagram.png');
  assert.equal(result.messages[0]?.text, `![架构图](dsh-attachment://${attachmentId})`);
  assert.equal(JSON.stringify(result).includes('/work/a'), false);
});

test('transcript rewrites a relative link when the page starts mid-turn', async () => {
  const records = [
    { type: 'event' as const, event: { type: 'deliverables/presented', seq: 10, time: 2_000, data: { turn: 6, files: [{ path: '/work/a/prototypes/wps-objectives-m1.html' }] } } },
    { type: 'event' as const, event: { type: 'assistant/message', seq: 11, time: 3_000, data: { message: { id: 'a-mid', content: [{ type: 'text', text: '已更新：[wps-objectives-m1.html](prototypes/wps-objectives-m1.html)' }] } } } },
    { type: 'event' as const, event: { type: 'turn/end', seq: 12, time: 4_000, data: {} } },
  ];
  const { adapter } = setup({
    attachments: unusedAttachmentWiring,
    controller: { async events() { return { cursor: 12, records, hasMore: false }; } },
  });

  const result = await adapter.transcript(
    { sessionId: 's1', workspaceId: 'ws-a' },
    { signal: new AbortController().signal },
  );

  const assistant = result.messages.find((message) => message.id === 'a-mid');
  const attachmentId = result.messages
    .flatMap((message) => message.attachments ?? [])
    .find((attachment) => attachment.name === 'wps-objectives-m1.html')?.attachmentId;
  assert.ok(attachmentId);
  assert.equal(assistant?.text, `已更新：[wps-objectives-m1.html](dsh-attachment://${attachmentId})`);
});

test('transcript declares and rewrites a workspace Markdown image without present', async () => {
  const records = [
    { type: 'event' as const, event: { type: 'turn/start', seq: 20, time: 2_000, data: { turn: 7 } } },
    { type: 'event' as const, event: { type: 'assistant/message', seq: 21, time: 3_000, data: { message: { id: 'a-image', content: [{ type: 'text', text: '![首屏](prototypes/desktop.png)\n\n![外部](https://example.com/remote.png)' }] } } } },
    { type: 'event' as const, event: { type: 'turn/end', seq: 22, time: 4_000, data: {} } },
  ];
  const { adapter } = setup({
    attachments: unusedAttachmentWiring,
    controller: { async events() { return { cursor: 22, records, hasMore: false }; } },
  });

  const result = await adapter.transcript(
    { sessionId: 's1', workspaceId: 'ws-a' },
    { signal: new AbortController().signal },
  );

  const assistant = result.messages.find((message) => message.id === 'a-image');
  const attachment = result.messages
    .flatMap((message) => message.attachments ?? [])
    .find((item) => item.name === 'desktop.png');
  assert.ok(attachment);
  assert.equal(attachment.kind, 'image');
  assert.equal(
    assistant?.text,
    `![首屏](dsh-attachment://${attachment.attachmentId})\n\n![外部](https://example.com/remote.png)`,
  );
  assert.equal(result.messages.flatMap((message) => message.attachments ?? []).length, 1);
});

test('transcript rewrites a relative delivered-file link against the workspace root', async () => {
  const records = [
    { type: 'event' as const, event: { type: 'turn/start', seq: 1, time: 1_000, data: { turn: 1 } } },
    { type: 'event' as const, event: { type: 'deliverables/presented', seq: 2, time: 2_000, data: { turn: 1, files: [{ path: '/work/a/prototypes/wps-objectives-m1.html' }] } } },
    { type: 'event' as const, event: { type: 'assistant/message', seq: 3, time: 3_000, data: { message: { id: 'a1', content: [{ type: 'text', text: '已更新：[wps-objectives-m1.html](prototypes/wps-objectives-m1.html)' }] } } } },
    { type: 'event' as const, event: { type: 'turn/end', seq: 4, time: 4_000, data: {} } },
  ];
  const { adapter } = setup({
    attachments: unusedAttachmentWiring,
    controller: { async events() { return { cursor: records.at(-1)?.event.seq ?? 0, records, hasMore: false }; } },
  });

  const result = await adapter.transcript(
    { sessionId: 's1', workspaceId: 'ws-a' },
    { signal: new AbortController().signal },
  );

  const attachmentId = result.messages[0]?.attachments?.[0]?.attachmentId;
  assert.equal(result.messages[0]?.text, `已更新：[wps-objectives-m1.html](dsh-attachment://${attachmentId})`);
  assert.equal(JSON.stringify(result).includes('/work/a'), false);
});

test('transcript never mounts an empty turn delivery on the previous turn', async () => {
  const records = [
    { type: 'event' as const, event: { type: 'turn/start', seq: 1, time: 1_000, data: { turn: 1 } } },
    { type: 'event' as const, event: { type: 'assistant/message', seq: 2, time: 2_000, data: { message: { id: 'a1', content: [{ type: 'text', text: '上一轮' }] } } } },
    { type: 'event' as const, event: { type: 'turn/end', seq: 3, time: 3_000, data: {} } },
    { type: 'event' as const, event: { type: 'turn/start', seq: 4, time: 4_000, data: { turn: 2 } } },
    { type: 'event' as const, event: { type: 'deliverables/presented', seq: 5, time: 5_000, data: { turn: 2, files: [{ path: '/work/a/diagram.png' }] } } },
    { type: 'event' as const, event: { type: 'turn/end', seq: 6, time: 6_000, data: {} } },
  ];
  const { adapter } = setup({
    attachments: unusedAttachmentWiring,
    controller: { async events() { return { cursor: records.at(-1)?.event.seq ?? 0, records, hasMore: false }; } },
  });

  const result = await adapter.transcript(
    { sessionId: 's1', workspaceId: 'ws-a' },
    { signal: new AbortController().signal },
  );

  assert.equal(result.messages.length, 2);
  assert.equal(result.messages[0]?.attachments, undefined);
  assert.equal(result.messages[1]?.delivery, true);
  assert.equal(result.messages[1]?.seq, 5);
  assert.equal(result.messages[1]?.attachments?.[0]?.name, 'diagram.png');
});

test('transcript projects user attachments and fetches their durable Host bytes', async () => {
  const imageRef = `sha256:${'a'.repeat(64)}`;
  const fileRef = `sha256:${'b'.repeat(64)}`;
  const records = [
    { type: 'event' as const, event: { type: 'user/message', seq: 7, time: 7_000, data: {
      id: 'u-7', role: 'user', source: { kind: 'user' },
      content: [
        { type: 'text', text: '看图和文件' },
        { type: 'image', attachment: {
          attachmentId: imageRef, mediaType: 'image/png', bytes: 3, width: 640, height: 480, name: '拍摄.png',
        } },
        { type: 'file', attachment: { attachmentId: fileRef, name: 'notes.pdf', bytes: 4 } },
      ],
    } } },
  ];
  const uploaded: string[] = [];
  const { adapter } = setup({
    attachments: {
      async readBytes() { throw new Error('message attachments must not use workspace paths'); },
      async readMessage({ declaration }) {
        if (declaration.kind === 'image') {
          assert.equal(declaration.reference.attachmentId, imageRef);
          return new Uint8Array([1, 2, 3]);
        }
        assert.equal(declaration.reference.attachmentId, fileRef);
        return new Uint8Array([4, 5, 6, 7]);
      },
      async upload({ attachmentId }) { uploaded.push(attachmentId); },
    },
    controller: { async events() { return { cursor: records.at(-1)?.event.seq ?? 0, records, hasMore: false }; } },
  });

  const result = await adapter.transcript(
    { sessionId: 's1', workspaceId: 'ws-a' },
    { signal: new AbortController().signal },
  );
  assert.equal(result.messages.length, 1);
  assert.equal(result.messages[0]?.text, '看图和文件');
  assert.deepEqual(result.messages[0]?.attachments?.map((attachment) => ({
    source: attachment.source, name: attachment.name, mime: attachment.mime, state: attachment.state,
  })), [
    { source: 'message', name: '拍摄.png', mime: 'image/png', state: 'known' },
    { source: 'message', name: 'notes.pdf', mime: 'application/pdf', state: 'known' },
  ]);
  assert.equal(result.messages[0]?.attachments?.[0]?.width, 640);
  assert.equal(JSON.stringify(result).includes('sha256:'), false);

  const ids = result.messages[0]?.attachments?.map((attachment) => attachment.attachmentId) ?? [];
  for (const attachmentId of ids) {
    const fetched = await adapter['attachment.fetch'](
      { sessionId: 's1', workspaceId: 'ws-a', attachmentId },
      { signal: new AbortController().signal },
    );
    assert.equal(fetched.status, 'ready');
  }
  assert.deepEqual(uploaded, ids);
});

test('attachment fetch rebuilds a missing declaration index after Connector reload', async () => {
  const records = [
    { type: 'event' as const, event: { type: 'user/message', seq: 7, time: 7_000, data: {
      id: 'u-7', role: 'user', source: { kind: 'user' },
      content: [{ type: 'image', attachment: {
        attachmentId: `sha256:${'a'.repeat(64)}`, mediaType: 'image/png', bytes: 3, width: 10, height: 10,
      } }],
    } } },
  ];
  const attachmentId = attachmentID('s1', 'message', 7, 0);
  const uploaded: string[] = [];
  let eventReads = 0;
  const { adapter } = setup({
    attachments: {
      async readBytes() { throw new Error('message attachments must not use workspace paths'); },
      async readMessage() { return new Uint8Array([1, 2, 3]); },
      async upload({ attachmentId: uploadedId }) { uploaded.push(uploadedId); },
    },
    controller: { async events() { eventReads += 1; return { cursor: 7, records, hasMore: false }; } },
  });

  const fetched = await adapter['attachment.fetch'](
    { sessionId: 's1', workspaceId: 'ws-a', attachmentId },
    { signal: new AbortController().signal },
  );

  assert.equal(fetched.status, 'ready');
  assert.deepEqual(uploaded, [attachmentId]);
  assert.equal(eventReads, 1, 'only the lazy transcript recovery reads events');
});

test('attachment-only user messages remain in the mobile transcript', async () => {
  const records = [
    { type: 'event' as const, event: { type: 'user/message', seq: 8, time: 8_000, data: {
      id: 'u-8', role: 'user', source: { kind: 'user' },
      content: [{ type: 'file', attachment: {
        attachmentId: `sha256:${'c'.repeat(64)}`, name: 'only.zip', bytes: 4,
      } }],
    } } },
  ];
  const { adapter } = setup({
    attachments: {
      async readBytes() { throw new Error('not used'); },
      async readMessage() { return new Uint8Array([1, 2, 3, 4]); },
      async upload() {},
    },
    controller: { async events() { return { cursor: records.at(-1)?.event.seq ?? 0, records, hasMore: false }; } },
  });

  const result = await adapter.transcript(
    { sessionId: 's1', workspaceId: 'ws-a' },
    { signal: new AbortController().signal },
  );
  assert.equal(result.messages.length, 1);
  assert.equal(result.messages[0]?.role, 'user');
  assert.equal(result.messages[0]?.text, '');
  assert.equal(result.messages[0]?.attachments?.[0]?.name, 'only.zip');
});

test('transcript applies one attachment budget across user and delivery sources', async () => {
  const messageBlocks = Array.from({ length: 10 }, (_, index) => ({
    type: 'file',
    attachment: { attachmentId: `sha256:${String(index).repeat(64).slice(0, 64)}`, name: `user-${index}.txt`, bytes: 4 },
  }));
  const records = [
    { type: 'event' as const, event: { type: 'user/message', seq: 1, time: 1_000, data: {
      id: 'u-budget', role: 'user', source: { kind: 'user' },
      content: [{ type: 'text', text: 'mixed sources' }, ...messageBlocks],
    } } },
    { type: 'event' as const, event: { type: 'turn/start', seq: 2, time: 2_000, data: { turn: 1 } } },
    { type: 'event' as const, event: { type: 'deliverables/presented', seq: 3, time: 3_000, data: {
      turn: 1, files: Array.from({ length: 4 }, (_, index) => ({ path: `/work/a/delivered-${index}.txt` })),
    } } },
    { type: 'event' as const, event: { type: 'assistant/message', seq: 4, time: 4_000, data: {
      message: { id: 'a-budget', content: [{ type: 'text', text: 'done' }] },
    } } },
  ];
  const { adapter } = setup({
    attachments: unusedAttachmentWiring,
    controller: { async events() { return { cursor: records.at(-1)?.event.seq ?? 0, records, hasMore: false }; } },
  });

  const result = await adapter.transcript(
    { sessionId: 's1', workspaceId: 'ws-a' },
    { signal: new AbortController().signal },
  );
  const count = result.messages.reduce((total, item) => total + (item.attachments?.length ?? 0), 0);
  assert.equal(count, 12);
  assert.notEqual(result.truncated, true);
  assert.ok(result.messages.some((item) => item.text === 'mixed sources'));
  assert.ok(result.messages.some((item) => item.text === 'done'));
  assert.ok(Buffer.byteLength(JSON.stringify(result)) <= 64 * 1024);
});

test('transcript keeps replies between 4,000 chars and 32 KiB inline verbatim without silent truncation', async () => {
  const longText = '这是一段需要完整展示的正文。'.repeat(500); // 7,000 Chinese characters (~21 KiB UTF-8)
  assert.ok(longText.length > 4_000);
  assert.ok(Buffer.byteLength(longText, 'utf8') < 32 * 1024);
  const records = [
    { type: 'event' as const, event: { type: 'user/message', seq: 1, time: 1_000, data: {
      id: 'u-long', role: 'user', source: { kind: 'user' }, surfaceOp: 'append',
      content: [{ type: 'text', text: '详细说明' }],
    } } },
    { type: 'event' as const, event: { type: 'turn/start', seq: 2, time: 2_000, data: { turn: 1 } } },
    { type: 'event' as const, event: { type: 'assistant/message', seq: 3, time: 3_000, surfaceOp: 'append', data: {
      turn: 1, step: 1, message: { id: 'a-long', content: [{ type: 'text', text: longText }] },
    } } },
  ];
  const { adapter } = setup({
    controller: { async events() { return { cursor: 3, records, hasMore: false }; } },
  });
  const result = await adapter.transcript({ sessionId: 's1', workspaceId: 'ws-a' }, { signal: new AbortController().signal });
  const reply = result.messages.find((item) => item.id === 'a-long');
  assert.equal(reply?.text, longText);
  assert.equal(reply?.idPersistent, true);
  assert.notEqual(result.truncated, true);
});

test('messages above 32 KiB return partialText preview and session.message.fetch reassembles exact UTF-8 text across tiny chunks', async () => {
  const tailMarker = '\n\n最后一行：提交完成 🎉🎉';
  const fullText = ('长正文段落内容，包含中英文 mixed text 与符号。\n').repeat(1_200) + '尾部表情🚀🚀' + tailMarker; // > 32 KiB
  assert.ok(Buffer.byteLength(fullText, 'utf8') > 32 * 1024);
  const records = [
    { type: 'event' as const, event: { type: 'user/message', seq: 1, time: 1_000, surfaceOp: 'append', data: {
      id: 'u-big', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: '详细输出' }],
    } } },
    { type: 'event' as const, event: { type: 'turn/start', seq: 2, time: 2_000, data: { turn: 1 } } },
    { type: 'event' as const, event: { type: 'assistant/message', seq: 3, time: 3_000, surfaceOp: 'append', data: {
      turn: 1, step: 7, message: { id: 'a-big', content: [{ type: 'text', text: fullText }] },
    } } },
    { type: 'event' as const, event: { type: 'turn/end', seq: 4, time: 12_000, data: { turn: 1, reason: { kind: 'completed' } } } },
  ];
  let hostCalls = 0;
  const { adapter } = setup({
    controller: {
      async events(request) {
        hostCalls += 1;
        // Mirror Host paginate inclusive throughSeq / exclusive beforeSeq semantics.
        const end = Math.min((request.throughSeq ?? 4) + 1, request.beforeSeq ?? 5);
        return { cursor: 4, records: records.filter((r) => r.event.seq < end), hasMore: false };
      },
    },
  });
  const signal = new AbortController().signal;
  const transcript = await adapter.transcript({ sessionId: 's1', workspaceId: 'ws-a' }, { signal });
  const preview = transcript.messages.find((item) => item.id === 'a-big');
  assert.ok(preview);
  assert.equal(preview.partialText, true);
  assert.equal(preview.fullTextBytes, Buffer.byteLength(fullText, 'utf8'));
  assert.ok(Buffer.byteLength(preview.text, 'utf8') <= 12 * 1024);
  assert.equal(preview.text.endsWith('…'), false);
  assert.equal(preview.step, 7);
  assert.notEqual(transcript.truncated, true);

  const chunkSize = 1_024; // minimum limit to stress multi-byte UTF-8 boundaries
  const parts: string[] = [];
  let offset = 0;
  let guard = 0;
  let lastPage: Awaited<ReturnType<typeof adapter['message.fetch']>> | undefined;
  while (true) {
    guard += 1;
    assert.ok(guard < 500, 'fetch loop must make bounded progress');
    const page = await adapter['message.fetch']({ sessionId: 's1', workspaceId: 'ws-a', seq: 3, offsetBytes: offset, limitBytes: chunkSize }, { signal });
    assert.equal(page.offsetBytes, offset);
    assert.ok(page.nextOffsetBytes - page.offsetBytes <= chunkSize);
    assert.equal(Buffer.byteLength(page.text, 'utf8'), page.nextOffsetBytes - page.offsetBytes);
    assert.equal(page.done, page.nextOffsetBytes === page.fullBytes);
    parts.push(page.text);
    lastPage = page;
    if (page.done) break;
    assert.ok(page.nextOffsetBytes > offset, 'non-final slice must advance offset');
    offset = page.nextOffsetBytes;
  }
  const assembled = parts.join('');
  assert.equal(assembled, fullText, 'every code point reassembles byte-for-byte');
  assert.equal(lastPage?.nextOffsetBytes, Buffer.byteLength(fullText, 'utf8'));

  // Non-message seq, replacement copy, out-of-range offset and cross-workspace access fail closed.
  await assert.rejects(
    adapter['message.fetch']({ sessionId: 's1', workspaceId: 'ws-a', seq: 2, offsetBytes: 0, limitBytes: 4_096 }, { signal }),
    (error: unknown) => asRecord(error).code === 'not_found',
  );
  await assert.rejects(
    adapter['message.fetch']({ sessionId: 's1', workspaceId: 'ws-a', seq: 3, offsetBytes: 1, limitBytes: 1_024 }, { signal }),
    (error: unknown) => asRecord(error).code === 'invalid_request',
    'an offset inside a multibyte code point is rejected instead of failing Server validation',
  );
  await assert.rejects(
    adapter['message.fetch']({ sessionId: 's1', workspaceId: 'ws-a', seq: 3, offsetBytes: 999_999_999, limitBytes: 4_096 }, { signal }),
    (error: unknown) => asRecord(error).code === 'invalid_request',
  );
  const beforeUnauthorized = hostCalls;
  await assert.rejects(
    adapter['message.fetch']({ sessionId: 's1', workspaceId: 'ws-foreign', seq: 3, offsetBytes: 0, limitBytes: 4_096 }, { signal }),
  );
  assert.equal(hostCalls, beforeUnauthorized, 'unauthorized fetch never touches Host events');
});

test('turns lifecycle metadata carries end reasons and reaches delta even when messages delta is empty', async () => {
  const records = [
    { type: 'event' as const, event: { type: 'turn/start', seq: 1, time: 1_000, data: { turn: 1 } } },
    { type: 'event' as const, event: { type: 'assistant/message', seq: 2, time: 2_000, data: { turn: 1, step: 1, message: { id: 'a1', content: [{ type: 'text', text: '答案一' }] } } } },
    { type: 'event' as const, event: { type: 'turn/end', seq: 3, time: 4_500, data: { turn: 1, reason: { kind: 'completed' } } } },
    { type: 'event' as const, event: { type: 'turn/start', seq: 10, time: 10_000, data: { turn: 2 } } },
    { type: 'event' as const, event: { type: 'turn/end', seq: 11, time: 12_000, data: { turn: 2, reason: { kind: 'aborted' } } } },
    { type: 'event' as const, event: { type: 'turn/start', seq: 20, time: 20_000, data: { turn: 3 } } },
    { type: 'event' as const, event: { type: 'assistant/message', seq: 21, time: 21_000, data: { turn: 3, message: { id: 'a3', content: [{ type: 'text', text: '部分失败前输出' }] } } } },
    { type: 'event' as const, event: { type: 'turn/end', seq: 22, time: 23_500, data: { turn: 3, reason: { kind: 'error', error: { code: 'TIMEOUT', message: 'Provider timeout sk-secret12345678' } } } } },
    { type: 'event' as const, event: { type: 'turn/start', seq: 30, time: 30_000, data: { turn: 4 } } },
    { type: 'event' as const, event: { type: 'turn/end', seq: 31, time: 31_000, data: { turn: 4, reason: { kind: 'max-tokens' } } } },
    { type: 'event' as const, event: { type: 'turn/start', seq: 40, time: 40_000, data: { turn: 5 } } },
  ];
  const { adapter } = setup({
    controller: {
      async events(request) {
        const end = Math.min((request.throughSeq ?? 40) + 1, request.beforeSeq ?? 41);
        return { cursor: 40, records: records.filter((r) => r.event.seq < end), hasMore: false };
      },
    },
  });
  const signal = new AbortController().signal;
  const transcript = await adapter.transcript({ sessionId: 's1', workspaceId: 'ws-a' }, { signal });
  assert.deepEqual(transcript.turns, [
    { turn: 1, startSeq: 1, startTime: new Date(1_000).toISOString(), endSeq: 3, endTime: new Date(4_500).toISOString(), reason: 'completed', durationMs: 3_500 },
    { turn: 2, startSeq: 10, startTime: new Date(10_000).toISOString(), endSeq: 11, endTime: new Date(12_000).toISOString(), reason: 'aborted', durationMs: 2_000 },
    { turn: 3, startSeq: 20, startTime: new Date(20_000).toISOString(), endSeq: 22, endTime: new Date(23_500).toISOString(), reason: 'error', durationMs: 3_500, errorMessage: 'Provider timeout ***' },
    { turn: 4, startSeq: 30, startTime: new Date(30_000).toISOString(), endSeq: 31, endTime: new Date(31_000).toISOString(), reason: 'max-tokens', durationMs: 1_000 },
    { turn: 5, startSeq: 40, startTime: new Date(40_000).toISOString() },
  ]);

  // Delta after turn 1 (afterSeq=3) still carries turn 2's turn/end even though it had no messages.
  const delta = await adapter.sync({ sessionId: 's1', workspaceId: 'ws-a', afterSeq: 3, limit: 10 }, { signal });
  const turn2 = delta.turns?.find((t) => t.turn === 2);
  assert.equal(turn2?.endSeq, 11);
  assert.equal(turn2?.reason, 'aborted');
  assert.equal(delta.projectionVersion, 3);
});

test('transcript only projects append-origin surface events and ignores replacement model copies', async () => {
  const records = [
    { type: 'event' as const, event: { type: 'user/message', seq: 1, time: 1_000, surfaceOp: 'append', data: {
      id: 'u1', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: '真实提问' }],
    } } },
    { type: 'event' as const, event: { type: 'turn/start', seq: 2, time: 2_000, data: { turn: 1 } } },
    { type: 'event' as const, event: { type: 'assistant/message', seq: 3, time: 3_000, surfaceOp: 'append', data: {
      turn: 1, message: { id: 'a1', content: [{ type: 'text', text: '真实回复一' }] },
    } } },
    { type: 'event' as const, event: { type: 'assistant/message', seq: 4, time: 4_000, surfaceOp: { op: 'replace', startSeq: 1, endSeq: 3 }, data: {
      turn: 1, message: { id: 'compact-summary', content: [{ type: 'text', text: '模型压缩替换摘要不应显示' }] },
    } } },
    { type: 'event' as const, event: { type: 'tool/call', seq: 5, time: 5_000, data: { callId: 'c1', name: 'bash', arguments: '{}' } } },
    { type: 'event' as const, event: { type: 'tool/result', seq: 6, time: 6_000, surfaceOp: 'append', data: {
      message: { toolCallId: 'c1', content: [{ type: 'text', text: 'ok' }], isError: false },
    } } },
    { type: 'event' as const, event: { type: 'tool/call', seq: 7, time: 7_000, data: { callId: 'c2', name: 'bash', arguments: '{}' } } },
    { type: 'event' as const, event: { type: 'tool/result', seq: 8, time: 8_000, surfaceOp: { op: 'replace' }, data: {
      message: { toolCallId: 'c2', content: [{ type: 'text', text: 'replaced' }], isError: false },
    } } },
    { type: 'event' as const, event: { type: 'user/message', seq: 9, time: 9_000, surfaceOp: { op: 'replace' }, data: {
      id: 'u-replaced', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: '替换 user 节点' }],
    } } },
    { type: 'event' as const, event: { type: 'assistant/message', seq: 10, time: 10_000, data: {
      turn: 1, message: { id: 'a-legacy', content: [{ type: 'text', text: '兼容旧无标记回复' }] },
    } } },
    { type: 'event' as const, event: { type: 'turn/end', seq: 11, time: 11_000, data: { turn: 1, reason: { kind: 'completed' } } } },
  ];
  const { adapter } = setup({
    controller: { async events() { return { cursor: 11, records, hasMore: false }; } },
  });
  const result = await adapter.transcript({ sessionId: 's1', workspaceId: 'ws-a' }, { signal: new AbortController().signal });
  assert.deepEqual(result.messages.map((item) => item.text), ['真实提问', '真实回复一', '', '兼容旧无标记回复']);
  assert.deepEqual(result.messages.map((item) => item.role), ['user', 'assistant', 'tool', 'assistant']);
  assert.equal(result.messages.find((item) => item.role === 'tool')?.toolCallId, 'c1');
});

test('queue actions target one authorized pending Host occurrence without submitting another prompt', async () => {
  const signal = new AbortController().signal;
  const address = { sessionId: 's1', workspaceId: 'ws-a' };
  const items = ['first', 'second'].map((id) => ({ id, rpcId: `req-${id}`, placement: 'queued' as const, content: [{ type: 'text', text: 'same' }] }));
  const changed: string[] = [];
  const { adapter } = setup({ controller: {
    async state() { return { queue: items }; },
    async updateQueue({ itemId, action }) {
      const index = items.findIndex((entry) => entry.id === itemId);
      assert.notEqual(index, -1);
      items.splice(index, 1);
      changed.push(action.kind);
      return { accepted: true };
    },
  } });
  assert.deepEqual(await adapter['queue.list'](address, { signal }), { items: items.map(({ id, rpcId }) => ({ id, requestId: rpcId, text: 'same' })) });
  await assert.rejects(adapter['queue.update']({ ...address, workspaceId: 'ws-b', itemId: 'first', action: 'remove' }, { signal }));
  const steer = { ...address, itemId: 'second', action: 'steer' as const };
  await adapter['queue.update'](steer, { signal });
  await assert.rejects(adapter['queue.update'](steer, { signal }), { code: 'conflict' });
  await adapter['queue.update']({ ...address, itemId: 'first', action: 'remove' }, { signal });
  assert.deepEqual(changed, ['steer', 'remove']);
  assert.deepEqual(await adapter['queue.list'](address, { signal }), { items: [] });
});

test('desktop edits invalidate a partial queue read and long Unicode instructions survive paging', async () => {
  const signal = new AbortController().signal;
  const address = { sessionId: 's1', workspaceId: 'ws-a' };
  let text = 'a'.repeat(8191) + '🌈继续\n';
  const { adapter } = setup({ controller: { async state() {
    return { queue: [{ id: 'item', placement: 'queued', content: [{ type: 'text', text }] },
      { id: 'hidden', placement: 'context', content: [{ type: 'text', text: 'private context' }] }] };
  } } });
  const first = await adapter['queue.list'](address, { signal });
  assert.ok(first.next);
  const second = await adapter['queue.list']({ ...address, ...first.next }, { signal });
  assert.equal(first.items[0]?.text + String(second.items[0]?.text), text);
  text = 'b' + text;
  await assert.rejects(adapter['queue.list']({ ...address, ...first.next }, { signal }), { code: 'conflict' });
});

test('cold Session queue null fails closed without treating it as empty or updating it', async () => {
  const signal = new AbortController().signal;
  const address = { sessionId: 's1', workspaceId: 'ws-a' };
  let updates = 0;
  const { adapter } = setup({ controller: {
    async state() { return { queue: null }; },
    async updateQueue() { updates += 1; return { accepted: true }; },
  } });
  await assert.rejects(adapter['queue.list'](address, { signal }), { code: 'conflict' });
  await assert.rejects(adapter['queue.update']({ ...address, itemId: 'pending', action: 'remove' }, { signal }), { code: 'conflict' });
  assert.equal(updates, 0);
});

test('generated expert directory authorizes workspace read and transcripts expose rejection state', async () => {
  const listed: string[] = [];
  const revision = 'a'.repeat(64);
  const { adapter } = setup({
    generatedExperts: {
      async list(workspaceId) {
        listed.push(workspaceId);
        return {
          experts: [{
            name: 'code-reviewer', displayName: '代码审查', description: '审查变更',
            profession: '工程师', revision, command: `/dshc-expert-code-reviewer-${revision.slice(0, 12)}`,
          }],
          unavailableCount: 2,
        };
      },
      async check() { throw new Error('not used by list'); },
      rejection: (sessionId) => sessionId === 's1' ? { reason: 'not-injected', at: 42 } : null,
    },
  });
  const signal = new AbortController().signal;
  const result = await adapter['expert.generated.list']({ workspaceId: 'ws-a' }, { signal });
  assert.equal(result.experts[0]?.name, 'code-reviewer');
  assert.equal(result.unavailableCount, 2);
  assert.deepEqual(listed, ['ws-a']);
  await assert.rejects(adapter['expert.generated.list']({ workspaceId: 'ws-b' }, { signal }), { code: 'workspace_forbidden' });
  await assert.rejects(adapter['expert.generated.list']({ workspaceId: 'ws-a', extra: true } as never, { signal }), { code: 'invalid_request' });
  await assert.rejects(adapter['expert.generated.list']({}, { signal }), { code: 'invalid_request' });

  const transcript = await adapter.transcript({ sessionId: 's1', workspaceId: 'ws-a' }, { signal });
  assert.deepEqual(transcript.expertRejected, { reason: 'not-injected', at: 42 });
});

test('generated expert prompt verifies the revision before prefixing the exact command', async () => {
  const revision = 'a'.repeat(64);
  const checked: { name: string; revision: string }[] = [];
  let failure: unknown;
  const { adapter, calls } = setup({
    generatedExperts: {
      async list() { return { experts: [], unavailableCount: 0 }; },
      async check(name, currentRevision) {
        checked.push({ name, revision: currentRevision });
        if (failure) throw failure;
        return { revision: currentRevision };
      },
      rejection: () => null,
    },
  });
  const signal = new AbortController().signal;
  const params = {
    sessionId: 's1', workspaceId: 'ws-a', mode: 'queue' as const,
    content: [{ type: 'text' as const, text: '请审查' }],
    expert: { name: 'code-reviewer', revision },
  };
  await adapter['generated-expert.prompt'](params, { signal, requestId: 'expert-request' });
  const prompt = calls.find((call): call is PromptCall => call[0] === 'prompt');
  assert.ok(prompt);
  assert.deepEqual(prompt[1].content, [{
    type: 'text', text: `/dshc-expert-code-reviewer-${revision.slice(0, 12)} 请审查`,
  }]);
  assert.equal(prompt[1].requestId, 'expert-request');
  assert.deepEqual(checked, [{ name: 'code-reviewer', revision }]);

  const before = calls.filter((call) => call[0] === 'prompt').length;
  failure = Object.assign(new Error('changed'), { code: 'expert_changed' });
  await assert.rejects(adapter['generated-expert.prompt'](params, { signal, requestId: 'expert-request-changed' }), { code: 'expert_changed' });
  assert.equal(calls.filter((call) => call[0] === 'prompt').length, before, 'preflight failure must not reach Host admission');
  failure = undefined;

  await assert.rejects(adapter['generated-expert.prompt']({
    ...params, content: [{ type: 'text', text: '/other command' }],
  }, { signal, requestId: 'expert-request-command' }), { code: 'invalid_request' });
  await assert.rejects(adapter['generated-expert.prompt']({
    ...params, content: [{ type: 'text', text: `请检查 ${'/dshc-expert-other-' + revision.slice(0, 12)}` }],
  }, { signal, requestId: 'expert-request-token' }), { code: 'invalid_request' });
  await assert.rejects(adapter['generated-expert.prompt']({
    ...params, mode: 'steer' as never,
  }, { signal, requestId: 'expert-request-steer' }), { code: 'invalid_request' });
  await assert.rejects(adapter['generated-expert.prompt']({
    ...params, expert: { name: 'code-reviewer' },
  }, { signal, requestId: 'expert-request-invalid' }), { code: 'invalid_request' });
  await assert.rejects(adapter['generated-expert.prompt']({
    ...params, expert: { name: 'code-reviewer', revision, extra: true },
  }, { signal, requestId: 'expert-request-extra' }), { code: 'invalid_request' });
  assert.equal(calls.filter((call) => call[0] === 'prompt').length, before);
});

test('generated expert prompt supports attachment-only content', async () => {
  const revision = 'a'.repeat(64);
  const service = {
    async list() { return { experts: [], unavailableCount: 0 }; },
    async check(_name: string, currentRevision: string) { return { revision: currentRevision }; },
    rejection: () => null,
  };
  const attachments = setup({
    generatedExperts: service,
    promptAttachments: {
      uploads: {
        async uploadImageStream() { return { receiptId: 'receipt-image' }; },
        async uploadStream() { throw new Error('image content must stay an image'); },
      },
      downloads: async () => new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1]),
    },
  });
  await attachments.adapter['generated-expert.prompt']({
    sessionId: 's1', workspaceId: 'ws-a', mode: 'queue',
    content: [{ type: 'image', attachmentId: 'atu_image', name: '拍摄.png', mime: 'image/png' }],
    expert: { name: 'code-reviewer', revision },
  }, { signal: new AbortController().signal, requestId: 'attachment-only-expert' });
  const prompt = attachments.calls.find((call): call is PromptCall => call[0] === 'prompt');
  assert.ok(prompt);
  assert.deepEqual(prompt[1].content, [
    { type: 'text', text: `/dshc-expert-code-reviewer-${revision.slice(0, 12)}` },
    { type: 'file', receiptId: 'receipt-image' },
  ]);
});

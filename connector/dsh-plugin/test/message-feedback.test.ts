import assert from 'node:assert/strict';
import test from 'node:test';
import type {
  HostMessageFeedbackItem,
  HostMessageFeedbackService,
  SessionController,
  WorkspaceRegistry,
} from '../src/host-api.js';
import type { ConnectorScope } from '../src/types.js';
import { HostSessionAdapter } from '../src/lib/host-session-adapter.js';
import { WorkspacePolicy } from '../src/lib/workspace-policy.js';
import { fixtureWorkspace, fixtureWorkspaceRegistry } from './workspace-fixture.js';

const item: HostMessageFeedbackItem = {
  messageId: 'assistant-1',
  rating: 'negative',
  category: 'instruction-following',
  note: '遗漏了约束',
  version: 'version-1',
  createdAt: 1_700_000_000_000,
  updatedAt: 1_700_000_000_100,
};

interface SetupOptions {
  readonly scopes?: readonly ConnectorScope[];
  readonly feedback?: HostMessageFeedbackService;
  readonly events?: SessionController['events'];
}

function setup(options: SetupOptions = {}) {
  const controller: SessionController = {
    async list() { return { items: [] }; },
    async create() { return { sessionId: 'unused' }; },
    async events(request, signal) {
      if (options.events) return options.events(request, signal);
      return { cursor: 0, records: [], hasMore: false };
    },
    async prompt() { return { accepted: true }; },
    async projections() { return { kind: 'sequenced' as const, asOfSeq: 0, values: {} }; },
    async resolveAgent(sessionId) { return { agent: { id: sessionId, model: { select() {} } } }; },
    cancel() { return { accepted: true }; },
    async *follow() {},
  };
  const workspaceRegistry: WorkspaceRegistry = fixtureWorkspaceRegistry([
    fixtureWorkspace({ id: 'ws-1', path: '/work/1', title: 'One', sessionIds: ['s1'] }),
    fixtureWorkspace({ id: 'ws-2', path: '/work/2', title: 'Two', sessionIds: ['s2'] }),
  ]);
  const adapter = new HostSessionAdapter({
    controller,
    modelController: {
      async catalog() {
        return { default: { provider: 'test', model: 'test' }, routableProviders: [], groups: [], failures: [] };
      },
    },
    workspaceRegistry,
    llm: { listProviders: () => [], async listModels() { return []; }, async resolveCallConfig() { return {}; } },
    policy: new WorkspacePolicy({
      workspaces: [{ id: 'ws-1', name: 'One', path: '/work/1' }],
      scopes: options.scopes ?? ['read', 'prompt'],
    }),
    deviceId: 'dev-1',
    emit: () => {},
    logger: { warn() {} },
    ...(options.feedback ? { messageFeedback: options.feedback } : {}),
  });
  return { adapter };
}

function feedbackService(overrides: Partial<HostMessageFeedbackService> = {}): HostMessageFeedbackService {
  return {
    async list() { return { ok: true, value: { items: [item] } }; },
    async put() { return { ok: true, value: item }; },
    async delete() { return { ok: true, value: { absent: true as const } }; },
    ...overrides,
  };
}

async function assertFeedbackRejection(
  method: 'list' | 'put' | 'delete',
  hostCode: string,
  expectedCode: 'not_found' | 'conflict' | 'internal_error',
): Promise<void> {
  const hostFailure = (): never => {
    throw Object.assign(new Error('secret Host persistence detail'), { code: hostCode });
  };
  const { adapter } = setup({ feedback: feedbackService({
    async list() { return hostFailure(); },
    async put() { return hostFailure(); },
    async delete() { return hostFailure(); },
  }) });
  const params = method === 'list'
    ? { sessionId: 's1', workspaceId: 'ws-1' }
    : method === 'put'
      ? { sessionId: 's1', workspaceId: 'ws-1', messageId: item.messageId, rating: 'negative', ifVersion: item.version }
      : { sessionId: 's1', workspaceId: 'ws-1', messageId: item.messageId, ifVersion: item.version };
  await assert.rejects(adapter[`feedback.${method}`](params as never, context), (error: unknown) => {
    assert.equal((error as { code?: unknown }).code, expectedCode);
    assert.doesNotMatch(String((error as Error).message), /secret Host persistence detail/);
    return true;
  });
}

const context = { signal: new AbortController().signal, requestId: 'req-feedback-context' };

test('feedback.list requires prompt and returns only stable item fields', async () => {
  const requests: unknown[] = [];
  const service = feedbackService({
    async list(request) { requests.push(request); return { ok: true, value: { items: [item] } }; },
  });
  const readOnly = setup({ scopes: ['read'], feedback: service }).adapter;
  await assert.rejects(readOnly['feedback.list']({ sessionId: 's1', workspaceId: 'ws-1' }, context), { code: 'permission_denied' });
  assert.equal(requests.length, 0);

  const { adapter } = setup({ scopes: ['prompt'], feedback: service });
  assert.deepEqual(await adapter['feedback.list']({ sessionId: 's1', workspaceId: 'ws-1' }, context), { items: [item] });
  assert.deepEqual(requests, [{ sessionId: 's1' }]);
});

test('feedback.put forwards the exact Host mutation without workspace or request envelope fields', async () => {
  const requests: unknown[] = [];
  const service = feedbackService({
    async put(request) { requests.push(request); return { ok: true, value: item }; },
  });
  const { adapter } = setup({ feedback: service });
  const result = await adapter['feedback.put']({
    sessionId: 's1', workspaceId: 'ws-1', messageId: item.messageId,
    rating: 'negative', category: 'instruction-following', note: item.note, ifVersion: null,
  }, { ...context, requestId: 'req-feedback-1' });
  assert.deepEqual(result, item);
  assert.deepEqual(requests, [{
    sessionId: 's1', messageId: item.messageId, rating: 'negative',
    category: 'instruction-following', note: item.note, ifVersion: null,
  }]);
});

test('feedback.delete returns the stable absent postcondition', async () => {
  const requests: unknown[] = [];
  const service = feedbackService({
    async delete(request) { requests.push(request); return { ok: true, value: { absent: true as const } }; },
  });
  const { adapter } = setup({ feedback: service });
  assert.deepEqual(await adapter['feedback.delete']({
    sessionId: 's1', workspaceId: 'ws-1', messageId: item.messageId, ifVersion: item.version,
  }, { ...context, requestId: 'req-feedback-delete-1' }), { absent: true });
  assert.deepEqual(requests, [{ sessionId: 's1', messageId: item.messageId, ifVersion: item.version }]);
});

test('feedback commands reject a session outside the authorized workspace before Host access', async () => {
  let calls = 0;
  const service = feedbackService({
    async list() { calls += 1; return { ok: true, value: { items: [] } }; },
    async put() { calls += 1; return { ok: true, value: item }; },
    async delete() { calls += 1; return { ok: true, value: { absent: true as const } }; },
  });
  const { adapter } = setup({ feedback: service });
  await assert.rejects(adapter['feedback.list']({ sessionId: 's2', workspaceId: 'ws-1' }, context), { code: 'workspace_forbidden' });
  await assert.rejects(adapter['feedback.put']({
    sessionId: 's2', workspaceId: 'ws-1', messageId: item.messageId, rating: 'positive', ifVersion: null,
  }, { ...context, requestId: 'req-denied-put' }), { code: 'workspace_forbidden' });
  await assert.rejects(adapter['feedback.delete']({
    sessionId: 's2', workspaceId: 'ws-1', messageId: item.messageId, ifVersion: item.version,
  }, { ...context, requestId: 'req-denied-delete' }), { code: 'workspace_forbidden' });
  assert.equal(calls, 0);
});

test('Host business failures map to stable Connector error codes without leaking conflict payloads', async () => {
  const cases = [
    { hostCode: 'version-conflict', code: 'conflict' },
    { hostCode: 'session-not-found', code: 'not_found' },
    { hostCode: 'target-not-found', code: 'not_found' },
    { hostCode: 'note-blank', code: 'invalid_request' },
    { hostCode: 'note-too-large', code: 'payload_too_large' },
  ] as const;
  for (const failure of cases) {
    const service = feedbackService({
      async put() {
        return {
          ok: false,
          error: failure.hostCode === 'version-conflict'
            ? { code: failure.hostCode, current: item }
            : { code: failure.hostCode },
        };
      },
    });
    const { adapter } = setup({ feedback: service });
    await assert.rejects(adapter['feedback.put']({
      sessionId: 's1', workspaceId: 'ws-1', messageId: item.messageId, rating: 'negative', ifVersion: item.version,
    }, { ...context, requestId: `req-${failure.hostCode}` }), { code: failure.code });
  }
});

test('feedback.list maps 0.3 Session resolution rejections to stable safe errors', async () => {
  await assertFeedbackRejection('list', 'session/not-found', 'not_found');
  await assertFeedbackRejection('list', 'session/agent-busy', 'conflict');
  await assertFeedbackRejection('list', 'session/writer-held', 'conflict');
  await assertFeedbackRejection('list', 'gateway/internal', 'internal_error');
});

test('feedback.put maps 0.3 Session resolution rejections to stable safe errors', async () => {
  await assertFeedbackRejection('put', 'session/not-found', 'not_found');
  await assertFeedbackRejection('put', 'session/agent-busy', 'conflict');
  await assertFeedbackRejection('put', 'session/writer-held', 'conflict');
  await assertFeedbackRejection('put', 'gateway/internal', 'internal_error');
});

test('feedback.delete maps 0.3 Session resolution rejections to stable safe errors', async () => {
  await assertFeedbackRejection('delete', 'session/not-found', 'not_found');
  await assertFeedbackRejection('delete', 'session/agent-busy', 'conflict');
  await assertFeedbackRejection('delete', 'session/writer-held', 'conflict');
  await assertFeedbackRejection('delete', 'gateway/internal', 'internal_error');
});

test('missing or partial Host messageFeedback service degrades every operation explicitly', async () => {
  for (const service of [undefined, {} as HostMessageFeedbackService]) {
    const { adapter } = setup({ ...(service ? { feedback: service } : {}) });
    await assert.rejects(adapter['feedback.list']({ sessionId: 's1', workspaceId: 'ws-1' }, context), { code: 'method_not_supported' });
    await assert.rejects(adapter['feedback.put']({
      sessionId: 's1', workspaceId: 'ws-1', messageId: item.messageId, rating: 'positive', ifVersion: null,
    }, { ...context, requestId: 'req-unsupported-put' }), { code: 'method_not_supported' });
    await assert.rejects(adapter['feedback.delete']({
      sessionId: 's1', workspaceId: 'ws-1', messageId: item.messageId, ifVersion: item.version,
    }, { ...context, requestId: 'req-unsupported-delete' }), { code: 'method_not_supported' });
  }
});

test('feedback input rejects unknown fields, invalid enum values and ambiguous versions before Host access', async () => {
  let calls = 0;
  const service = feedbackService({
    async put() { calls += 1; return { ok: true, value: item }; },
    async delete() { calls += 1; return { ok: true, value: { absent: true as const } }; },
  });
  const { adapter } = setup({ feedback: service });
  const put = {
    sessionId: 's1', workspaceId: 'ws-1', messageId: item.messageId, rating: 'positive', ifVersion: null as string | null,
  };
  for (const params of [
    { ...put, requestId: 'body-request' },
    { ...put, rating: 'neutral' },
    { ...put, category: 'other-things' },
    { ...put, category: null },
    { ...put, note: '   ' },
    { ...put, note: null },
    { ...put, ifVersion: undefined },
    { ...put, ifVersion: 1 },
  ]) {
    await assert.rejects(adapter['feedback.put'](params as never, { ...context, requestId: 'req-invalid-put' }), { code: 'invalid_request' });
  }
  await assert.rejects(adapter['feedback.delete']({
    sessionId: 's1', workspaceId: 'ws-1', messageId: item.messageId, ifVersion: null,
  } as never, { ...context, requestId: 'req-invalid-delete' }), { code: 'invalid_request' });
  assert.equal(calls, 0);
});

test('transcript marks only real Host payload ids as persistent feedback targets', async () => {
  const records = [
    { type: 'event' as const, event: { type: 'assistant/message', seq: 1, time: 1_000, data: { message: { id: 'host-real-id', content: [{ type: 'text', text: 'real' }] } } } },
    { type: 'event' as const, event: { type: 'assistant/message', seq: 2, time: 2_000, data: { message: { content: [{ type: 'text', text: 'missing id' }] } } } },
    { type: 'event' as const, event: { type: 'assistant/message', seq: 3, time: 3_000, data: { message: { id: '', content: [{ type: 'text', text: 'empty id' }] } } } },
  ];
  const { adapter } = setup({
    events: async () => ({ cursor: 3, records, hasMore: false }),
  });
  const result = await adapter.transcript({ sessionId: 's1', workspaceId: 'ws-1' }, context);
  assert.deepEqual(result.messages.map((message) => ({
    id: message.id, idPersistent: message.idPersistent,
  })), [
    { id: 'host-real-id', idPersistent: true },
    { id: 'message-2', idPersistent: undefined },
    { id: 'message-3', idPersistent: undefined },
  ]);
});

test('malformed Host items fail closed instead of crossing the stable DTO boundary', async () => {
  const service = feedbackService({
    async list() {
      return { ok: true, value: { items: [{ ...item, sessionId: 's1', createdAt: 'not-a-number' }] as unknown as HostMessageFeedbackItem[] } };
    },
  });
  const { adapter } = setup({ feedback: service });
  await assert.rejects(adapter['feedback.list']({ sessionId: 's1', workspaceId: 'ws-1' }, context), { code: 'internal_error' });
});

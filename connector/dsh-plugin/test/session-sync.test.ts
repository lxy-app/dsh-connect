import assert from 'node:assert/strict';
import test from 'node:test';
import { HostSessionAdapter } from '../src/lib/host-session-adapter.js';
import type { AttachmentWiring, HostSessionAdapterOptions } from '../src/lib/host-session-adapter.js';
import { CommandHandler } from '../src/lib/command-handler.js';
import { sessionMessageFetchInput, sessionSyncInput } from '../src/lib/input-validation.js';
import { WorkspacePolicy } from '../src/lib/workspace-policy.js';
import type {
  SessionController,
  SessionEventEntry,
  SessionPage,
  SessionPageRequest,
} from '../src/host-api.js';
import type { MessageTransport, TransportEnvelope } from '../src/types.js';
import { fixtureWorkspace, fixtureWorkspaceRegistry } from './workspace-fixture.js';

type Spec =
  | { kind: 'turn/start'; turn: number }
  | { kind: 'turn/end' }
  | { kind: 'user'; text: string; id?: string; sourceKind?: string }
  | { kind: 'assistant'; text: string; id?: string }
  | { kind: 'call'; callId: string; name?: string; args?: unknown }
  | { kind: 'result'; callId: string; isError?: boolean }
  | { kind: 'present'; turn: number; path: string }
  | { kind: 'other'; type?: string };

const T0 = 1_700_000_000_000;

function wireEvent(type: string, seq: number, data: unknown): SessionEventEntry {
  return { type: 'event', event: { type, seq, time: T0 + seq * 1_000, data } };
}

function buildLog(specs: readonly Spec[]): SessionEventEntry[] {
  return specs.map((spec, seq) => {
    switch (spec.kind) {
      case 'turn/start': return wireEvent('turn/start', seq, { turn: spec.turn });
      case 'turn/end': return wireEvent('turn/end', seq, {});
      case 'user':
        return wireEvent('user/message', seq, {
          ...(spec.id ? { id: spec.id } : {}),
          role: 'user',
          source: { kind: spec.sourceKind ?? 'user' },
          content: spec.text ? [{ type: 'text', text: spec.text }] : [],
        });
      case 'assistant':
        return wireEvent('assistant/message', seq, {
          message: {
            ...(spec.id ? { id: spec.id } : {}),
            role: 'assistant',
            content: [{ type: 'text', text: spec.text }],
          },
        });
      case 'call':
        return wireEvent('tool/call', seq, {
          callId: spec.callId,
          name: spec.name ?? 'bash',
          arguments: spec.args ?? { command: 'ls' },
        });
      case 'result':
        return wireEvent('tool/result', seq, {
          message: {
            toolCallId: spec.callId,
            content: [{ type: 'text', text: 'tool output' }],
            isError: spec.isError ?? false,
          },
        });
      case 'present':
        return wireEvent('deliverables/presented', seq, { turn: spec.turn, files: [{ path: spec.path }] });
      case 'other': return wireEvent(spec.type ?? 'request/header', seq, {});
    }
  });
}

/** Faithful mirror of DSH 0.4 paginate(): backward from min(throughSeq+1, beforeSeq), maxMessages counts append user/assistant messages. */
function hostPaginate(
  log: readonly SessionEventEntry[],
  request: SessionPageRequest,
  recordBudget = false,
): SessionPage {
  assert.equal('afterSeq' in request, false, 'Connector must never pass afterSeq to Host events()');
  const observedCursor = log.length === 0 ? -1 : (log[log.length - 1]?.event.seq ?? -1);
  const cursor = request.throughSeq === undefined ? observedCursor : request.throughSeq;
  assert.ok(cursor <= observedCursor, `cut ${cursor} exceeds observed ${observedCursor}`);
  const maxMessages = request.maxMessages ?? 50;
  assert.ok(Number.isSafeInteger(maxMessages) && maxMessages > 0);
  const end = Math.min(cursor + 1, request.beforeSeq ?? cursor + 1);
  let cut = 0;
  if (recordBudget) {
    cut = Math.max(0, end - maxMessages);
  } else {
    let count = 0;
    for (let index = end - 1; index >= 0; index -= 1) {
      const event = log[index]?.event;
      assert.ok(event);
      if (event.type !== 'user/message' && event.type !== 'assistant/message') continue;
      count += 1;
      let groupStart = event.seq;
      if (Array.isArray(event.sourceEventSeqs)) {
        for (const source of event.sourceEventSeqs) {
          if (typeof source === 'number' && source < groupStart) groupStart = source;
        }
      }
      if (count >= maxMessages) {
        cut = groupStart;
        break;
      }
    }
  }
  return { cursor, records: log.slice(cut, end), hasMore: cut > 0 };
}

interface SetupOptions {
  readonly recordBudget?: boolean;
  readonly running?: boolean;
  readonly scopes?: readonly ('read' | 'prompt' | 'cancel')[];
  readonly onEvents?: (request: SessionPageRequest, callIndex: number) => SessionPage | undefined;
  readonly attachments?: AttachmentWiring;
  readonly generatedExperts?: HostSessionAdapterOptions['generatedExperts'];
}

function setup(log: readonly SessionEventEntry[], options: SetupOptions = {}) {
  const requests: SessionPageRequest[] = [];
  const stateRequests: string[] = [];
  let followCalls = 0;
  const controller: SessionController = {
    async list() { return { items: [] }; },
    async create() { return { sessionId: 's1' }; },
    async events(request: SessionPageRequest, _signal) {
      assert.ok(!('afterSeq' in request));
      const callIndex = requests.length;
      requests.push(request);
      const custom = options.onEvents?.(request, callIndex);
      return custom ?? hostPaginate(log, request, options.recordBudget ?? false);
    },
    async state(request) {
      stateRequests.push(request.sessionId);
      if (options.running === undefined) throw new Error('state unavailable');
      return { queue: null, running: options.running };
    },
    async prompt() { return { accepted: true }; },
    async projections() { return null; },
    async resolveAgent(sessionId) { return { agent: { id: sessionId, model: { select() {} } } }; },
    cancel() { return { accepted: true }; },
    follow(): AsyncIterable<never> {
      followCalls += 1;
      throw new Error('session.sync must never subscribe to follow or assistant.stream');
    },
  };
  const workspaceRegistry = fixtureWorkspaceRegistry([
    fixtureWorkspace({ id: 'ws-a', path: '/work/a', title: 'A', sessionIds: ['s1'] }),
    fixtureWorkspace({ id: 'ws-b', path: '/work/b', title: 'B', sessionIds: ['s2'] }),
  ]);
  const policy = new WorkspacePolicy({
    workspaces: [{ id: 'ws-a', name: 'A', path: '/work/a' }],
    scopes: options.scopes ?? ['read'],
  });
  const adapter = new HostSessionAdapter({
    controller,
    modelController: {
      async catalog() {
        return { default: { provider: 'deepseek', model: 'deepseek-chat' }, routableProviders: [], groups: [], failures: [] };
      },
    },
    llm: {
      listProviders: () => [],
      async listModels() { return []; },
      async resolveCallConfig(selection) { return selection; },
    },
    workspaceRegistry,
    policy,
    deviceId: 'dev-1',
    emit: () => { throw new Error('sync must not emit transport events'); },
    logger: { warn() {} },
    ...(options.attachments ? { attachments: options.attachments } : {}),
    ...(options.generatedExperts ? { generatedExperts: options.generatedExperts } : {}),
  });
  return {
    adapter,
    requests,
    stateRequests,
    followCalls: () => followCalls,
    signal: new AbortController().signal,
  };
}

const ALLOWED_RESULT_KEYS = new Set([
  'mode', 'messages', 'throughSeq', 'hasMore', 'projectionVersion', 'active',
  'turnEndSeq', 'truncated', 'expertRejected', 'historyCursor', 'historyHasMore', 'turns',
]);

function assertResultShape(result: SessionSyncResultLike, afterSeq?: number): void {
  for (const key of Object.keys(result)) assert.ok(ALLOWED_RESULT_KEYS.has(key), `unexpected key ${key}`);
  assert.ok(result.mode === 'snapshot' || result.mode === 'delta');
  assert.equal(result.projectionVersion, 3);
  assert.ok(Number.isSafeInteger(result.throughSeq) && result.throughSeq >= 0);
  assert.equal(typeof result.hasMore, 'boolean');
  assert.equal(typeof result.active, 'boolean');
  assert.ok(Array.isArray(result.messages));
  let previousSeq = -1;
  for (const message of result.messages) {
    assert.ok(Number.isSafeInteger(message.seq) && message.seq >= 0);
    assert.ok(message.seq > previousSeq, 'messages sorted ascending by seq');
    previousSeq = message.seq;
    if (result.mode === 'delta') {
      assert.ok(message.seq <= result.throughSeq, 'delta message seq never exceeds throughSeq');
      if (afterSeq !== undefined) assert.ok(message.seq > afterSeq, 'delta message seq > afterSeq');
    }
  }
  if (result.mode === 'snapshot') assert.equal(result.hasMore, false);
  // Must survive JSON serialization cleanly (no undefined functions, no class instances required).
  JSON.parse(JSON.stringify(result));
}

type SessionSyncResultLike = Awaited<ReturnType<HostSessionAdapter['sync']>>;

const unusedAttachments: AttachmentWiring = {
  async readBytes() { throw new Error('not used'); },
  async upload() { throw new Error('not used'); },
};

test('sync without afterSeq returns snapshot reusing transcript projection with cursor watermark and history cursor', async () => {
  const log = buildLog([
    { kind: 'user', text: 'first', id: 'u1' },
    { kind: 'turn/start', turn: 1 },
    { kind: 'assistant', text: 'answer 1', id: 'a1' },
    { kind: 'turn/end' },
    { kind: 'user', text: 'second', id: 'u2' },
    { kind: 'turn/start', turn: 2 },
    { kind: 'assistant', text: 'answer 2', id: 'a2' },
    { kind: 'turn/end' },
    { kind: 'user', text: 'third', id: 'u3' },
    { kind: 'turn/start', turn: 3 },
    { kind: 'assistant', text: 'answer 3', id: 'a3' },
    { kind: 'turn/end' },
  ]);
  const { adapter, requests, signal, followCalls } = setup(log, { running: false });
  const transcript = await adapter.transcript({ sessionId: 's1', workspaceId: 'ws-a', limit: 4 }, { signal });
  assert.equal(transcript.hasMore, true);
  assert.ok(transcript.nextCursor);

  const result = await adapter.sync({ sessionId: 's1', workspaceId: 'ws-a', limit: 4 }, { signal });
  assertResultShape(result);
  assert.equal(result.mode, 'snapshot');
  assert.equal(result.throughSeq, 11, 'throughSeq is the Host events page cursor');
  assert.deepEqual(result.messages, transcript.messages);
  assert.equal(result.active, transcript.active);
  assert.equal(result.turnEndSeq, transcript.turnEndSeq);
  assert.equal(result.hasMore, false, 'snapshot forward hasMore is false');
  assert.equal(result.historyHasMore, transcript.hasMore);
  assert.equal(result.historyCursor, transcript.nextCursor);
  assert.equal('nextCursor' in result, false);
  assert.equal('sessionId' in result, false);
  assert.equal('deviceId' in result, false);
  assert.equal('workspaceId' in result, false);
  assert.equal(followCalls(), 0);
  // One events() call for transcript and one for snapshot; snapshot does not pass throughSeq/afterSeq.
  assert.equal(requests.length, 2);
  assert.deepEqual(requests[1], { address: { kind: 'session', sessionId: 's1' }, maxMessages: 4, turnWindow: { minMessages: 4, minTurns: 1 } });
  assert.deepEqual(result.turns, transcript.turns);
});

test('sync snapshot on empty session clamps negative Host cursor to non-negative throughSeq', async () => {
  const { adapter, signal } = setup([]);
  const result = await adapter.sync({ sessionId: 's1', workspaceId: 'ws-a' }, { signal });
  assertResultShape(result);
  assert.equal(result.mode, 'snapshot');
  assert.equal(result.throughSeq, 0);
  assert.equal(result.hasMore, false);
  assert.equal(result.historyHasMore, false);
  assert.equal(result.historyCursor, undefined);
  assert.deepEqual(result.messages, []);
});

test('sync default limit is 100 and limit bounds snapshot Host page budget', async () => {
  const log = buildLog(Array.from({ length: 30 }, (_, index) => ({ kind: 'assistant', text: `m${index}` }) as Spec));
  const { adapter, requests, signal } = setup(log);
  const result = await adapter.sync({ sessionId: 's1', workspaceId: 'ws-a' }, { signal });
  assertResultShape(result);
  assert.equal(requests[0]?.maxMessages, 100);
  assert.equal(result.throughSeq, 29);
});

test('sync delta with no new events after afterSeq proves emptiness from observed cut and keeps watermark', async () => {
  const log = buildLog([
    { kind: 'user', text: 'hello', id: 'u1' },
    { kind: 'turn/start', turn: 1 },
    { kind: 'assistant', text: 'hi', id: 'a1' },
    { kind: 'turn/end' },
    { kind: 'other' }, // seq 4
  ]);
  const { adapter, requests, signal, followCalls } = setup(log, { running: false });
  const result = await adapter.sync({ sessionId: 's1', workspaceId: 'ws-a', afterSeq: 4, limit: 20 }, { signal });
  assertResultShape(result, 4);
  assert.equal(result.mode, 'delta');
  assert.equal(result.throughSeq, 4);
  assert.deepEqual(result.messages, []);
  assert.equal(result.hasMore, false);
  assert.equal(result.active, false);
  assert.equal(requests.length, 1, 'single observed events page proves no newer events');
  assert.equal(followCalls(), 0);

  // Client whose afterSeq somehow runs ahead of the log is never told it covered future seqs.
  const ahead = await adapter.sync({ sessionId: 's1', workspaceId: 'ws-a', afterSeq: 999 }, { signal });
  assertResultShape(ahead, 999);
  assert.equal(ahead.mode, 'delta');
  assert.equal(ahead.throughSeq, 4);
  assert.equal(ahead.hasMore, false);
});

test('sync delta advances throughSeq across displayless events even when messages is empty', async () => {
  const log = buildLog([
    { kind: 'user', text: 'old', id: 'u0' }, // seq 0 (<= afterSeq)
    { kind: 'other' }, // seq 1 non-display event
    { kind: 'other' }, // seq 2 non-display event
    { kind: 'other' }, // seq 3 non-display event
    { kind: 'other' }, // seq 4 non-display event
  ]);
  const { adapter, signal } = setup(log, { running: true });
  const result = await adapter.sync({ sessionId: 's1', workspaceId: 'ws-a', afterSeq: 0, limit: 10 }, { signal });
  assertResultShape(result, 0);
  assert.equal(result.mode, 'delta');
  assert.deepEqual(result.messages, []);
  assert.equal(result.throughSeq, 4, 'throughSeq advances to last covered event seq, not max message.seq');
  assert.equal(result.hasMore, false);
  assert.equal(result.active, true, 'running hint from controller.state is preserved');
});

test('sync delta bounds page by event record count, sets hasMore only for forward pages, and chains continuously', async () => {
  const log = buildLog([
    { kind: 'user', text: 'base' }, // seq 0
    { kind: 'turn/start', turn: 1 }, // seq 1
    { kind: 'assistant', text: 'part 1', id: 'a1' }, // seq 2
    { kind: 'call', callId: 'c1', name: 'bash', args: { command: 'ls -la' } }, // seq 3
    { kind: 'other' }, // seq 4 (non-display record inside page)
    { kind: 'result', callId: 'c1' }, // seq 5 (tool message seq 5)
    { kind: 'turn/end' }, // seq 6 (non-display tail record)
  ]);
  const { adapter, requests, signal } = setup(log, { running: false });

  // Page 1 covers event records seq 1..3 -> limit=3 event records, not 3 display messages.
  const page1 = await adapter.sync({ sessionId: 's1', workspaceId: 'ws-a', afterSeq: 0, limit: 3 }, { signal });
  assertResultShape(page1, 0);
  assert.equal(page1.mode, 'delta');
  assert.equal(page1.throughSeq, 3, 'last covered event record seq, beyond max message.seq=2');
  assert.equal(page1.hasMore, true, 'events 4..6 remain up to observed cut 6');
  assert.deepEqual(page1.messages.map((m) => m.seq), [2]);
  assert.equal(page1.active, false);

  // Page 2 continues from previous throughSeq and covers seq 4..6 (tool result at seq 5, turn/end at 6).
  const page2 = await adapter.sync({ sessionId: 's1', workspaceId: 'ws-a', afterSeq: page1.throughSeq, limit: 3 }, { signal });
  assertResultShape(page2, page1.throughSeq);
  assert.equal(page2.mode, 'delta');
  assert.equal(page2.throughSeq, 6);
  assert.equal(page2.hasMore, false, 'caught up to observed cut -> no more forward pages even though older history exists');
  assert.deepEqual(page2.messages.map((m) => ({ seq: m.seq, role: m.role })), [{ seq: 5, role: 'tool' }]);
  for (const request of requests) {
    assert.equal('afterSeq' in request, false);
    assert.equal('turnWindow' in request, false);
  }
});

test('sync delta preserves tool call/result pairing, duration and turn context across afterSeq boundary', async () => {
  const log = buildLog([
    { kind: 'user', text: 'run tool' }, // seq 0
    { kind: 'turn/start', turn: 4 }, // seq 1
    { kind: 'call', callId: 'tool-9', name: 'read', args: { path: '/work/a/README.md' } }, // seq 2 (before afterSeq)
    { kind: 'other' }, // seq 3
    { kind: 'other' }, // seq 4
    { kind: 'result', callId: 'tool-9' }, // seq 5 (> afterSeq 4)
    { kind: 'assistant', text: 'done reading', id: 'a-final' }, // seq 6
    { kind: 'turn/end' }, // seq 7
  ]);
  const { adapter, signal } = setup(log, { running: false });
  const result = await adapter.sync({ sessionId: 's1', workspaceId: 'ws-a', afterSeq: 4, limit: 50 }, { signal });
  assertResultShape(result, 4);
  assert.equal(result.mode, 'delta');
  assert.equal(result.throughSeq, 7);
  const tool = result.messages.find((m) => m.role === 'tool');
  assert.ok(tool, 'tool result is not lost when its tool call preceded afterSeq');
  assert.equal(tool.seq, 5);
  assert.equal(tool.toolName, 'read');
  assert.equal(tool.summary, 'README.md');
  assert.equal(tool.status, 'ok');
  assert.equal(tool.durationMs, 3_000, 'elapsed uses the original tool/call timestamp');
  assert.equal(tool.turn, 4, 'turn ordinal comes from the pre-afterSeq turn/start');
  const assistant = result.messages.find((m) => m.role === 'assistant');
  assert.equal(assistant?.turn, 4);
});

test('sync delta across pages assembles provably continuous records and returns forward hasMore', async () => {
  // 60 non-display events separated by user/assistant messages so one Host message-budget page cannot span everything.
  const specs: Spec[] = [{ kind: 'user', text: 'start' }];
  for (let index = 0; index < 60; index += 1) {
    specs.push({ kind: 'other' });
    if (index % 20 === 19) specs.push({ kind: 'assistant', text: `milestone ${index}` });
  }
  const log = buildLog(specs);
  const { adapter, requests, signal } = setup(log, { recordBudget: true });

  // With recordBudget Host pages of maxMessages=limit, afterSeq=2 limit=5 forces multi-page assembly.
  const result = await adapter.sync({ sessionId: 's1', workspaceId: 'ws-a', afterSeq: 2, limit: 5 }, { signal });
  assertResultShape(result, 2);
  assert.equal(result.mode, 'delta');
  assert.equal(result.throughSeq, 7, 'covers event records seq 3..7 (5 event records)');
  assert.equal(result.hasMore, true);
  assert.equal(result.throughSeq - 2 <= 5, true);
  assert.ok(requests.length <= 4, `bounded to at most 4 events calls, got ${requests.length}`);
  assert.ok(requests.some((request) => request.beforeSeq !== undefined), 'used backward beforeSeq paging');
});

test('sync falls back to snapshot when interval cannot be covered within page budget and never exceeds 4 Host pages', async () => {
  const log = buildLog(Array.from({ length: 120 }, (_, index) => (
  index % 10 === 0 ? { kind: 'assistant', text: `msg ${index}` } as Spec : { kind: 'other' } as Spec
  )));
  // Double that only ever returns tiny 2-record slices near the tail regardless of beforeSeq: cannot prove (afterSeq, throughSeq].
  const { adapter, requests, signal } = setup(log, {
    onEvents(request) {
      const throughSeq = request.throughSeq ?? 119;
      return {
        cursor: request.throughSeq ?? 119,
        records: log.slice(Math.max(0, Math.min(throughSeq + 1, request.beforeSeq ?? 120) - 2), Math.min(throughSeq + 1, request.beforeSeq ?? 120)),
        hasMore: true,
      };
    },
  });
  const result = await adapter.sync({ sessionId: 's1', workspaceId: 'ws-a', afterSeq: 1, limit: 50 }, { signal });
  assertResultShape(result, 1);
  assert.equal(result.mode, 'snapshot');
  assert.equal(result.hasMore, false);
  assert.equal(result.throughSeq, 119, 'fallback snapshot watermark is fresh observed Host cursor');
  assert.ok(typeof result.historyHasMore === 'boolean');
  assert.ok(requests.length <= 4, `total Host events calls including fallback must be <= 4, got ${requests.length}`);
});

test('sync falls back to snapshot on seq hole instead of fabricating a delta', async () => {
  const full = buildLog([
    { kind: 'user', text: 'u10' },
    { kind: 'assistant', text: 'a11' },
    { kind: 'assistant', text: 'a12' },
    { kind: 'other' }, // seq 13 hidden below
    { kind: 'assistant', text: 'a14' },
    { kind: 'assistant', text: 'a15' },
  ]);
  // Persistent seq 13 is never returned by this faulty page source: an unbridgeable hole inside (afterSeq, targetEndSeq].
  const sparse = full.filter((record) => record.event.seq !== 13);
  const { adapter, requests, signal } = setup(full, {
    onEvents(request) {
      const upper = Math.min(request.throughSeq ?? 15, (request.beforeSeq ?? 16) - 1);
      return { cursor: 15, records: sparse.filter((record) => record.event.seq <= upper && record.event.seq >= 8), hasMore: true };
    },
  });
  const result = await adapter.sync({ sessionId: 's1', workspaceId: 'ws-a', afterSeq: 9, limit: 20 }, { signal });
  assertResultShape(result, 9);
  assert.equal(result.mode, 'snapshot', 'seq hole must never be disguised as delta');
  assert.equal(result.hasMore, false);
  assert.ok(requests.length <= 4);
});

test('sync falls back to snapshot when tool result context cannot be found in budget', async () => {
  const log = buildLog([
    { kind: 'user', text: 'u' },
    ...Array.from({ length: 30 }, () => ({ kind: 'other' }) as Spec),
  ]);
  // tool/result at seq 40 whose tool/call is intentionally absent from the log window entirely.
  const orphanLog = [
    ...log,
    wireEvent('tool/result', 31, { message: { toolCallId: 'missing-call', isError: false } }),
    wireEvent('assistant/message', 32, { message: { id: 'a32', content: [{ type: 'text', text: 'after' }] } }),
  ];
  const { adapter, requests, signal } = setup(orphanLog, {
    onEvents(request) {
      // Only return the top records (seq >= 30) so the missing call is never provided.
      const before = request.beforeSeq ?? 33;
      return {
        cursor: 32,
        records: orphanLog.filter((record) => record.event.seq < before && record.event.seq >= 30),
        hasMore: true,
      };
    },
  });
  const result = await adapter.sync({ sessionId: 's1', workspaceId: 'ws-a', afterSeq: 29, limit: 10 }, { signal });
  assertResultShape(result);
  assert.notEqual(result.mode === 'delta' && result.messages.some((m) => m.role === 'tool'), true, 'must not emit partial/incomplete tool projection');
  assert.ok(requests.length <= 4);
});

test('sync delta mounts deliverable attachments and surfaces expertRejected without leaking desktop paths', async () => {
  const log = buildLog([
    { kind: 'user', text: 'make file' }, // seq 0
    { kind: 'turn/start', turn: 1 }, // seq 1
    { kind: 'present', turn: 1, path: '/work/a/report.txt' }, // seq 2
    { kind: 'assistant', text: 'File ready: [report.txt](/work/a/report.txt)', id: 'a-rep' }, // seq 3
    { kind: 'turn/end' }, // seq 4
  ]);
  const { adapter, signal } = setup(log, {
    attachments: unusedAttachments,
    running: false,
    generatedExperts: {
      async list() { return { experts: [], unavailableCount: 0 }; },
      async check() { return { revision: 'x' }; },
      rejection: (sessionId) => (sessionId === 's1' ? { reason: 'not-injected', at: 12345 } : null),
    },
  });
  const result = await adapter.sync({ sessionId: 's1', workspaceId: 'ws-a', afterSeq: 0, limit: 10 }, { signal });
  assertResultShape(result, 0);
  assert.equal(result.mode, 'delta');
  assert.equal(result.throughSeq, 4);
  assert.deepEqual(result.expertRejected, { reason: 'not-injected', at: 12345 });
  assert.equal(JSON.stringify(result).includes('/work/a'), false, 'desktop paths never leak in delta');
  const assistant = result.messages.find((m) => m.id === 'a-rep');
  assert.ok(assistant);
  const attachmentIds = result.messages.flatMap((m) => (m.attachments ?? []).map((a) => a.attachmentId));
  assert.ok(attachmentIds.length >= 1, 'deliverable declaration survives in delta');
});

test('sync enforces read scope and real session-to-workspace ownership', async () => {
  const log = buildLog([{ kind: 'user', text: 'hi' }]);
  const noRead = setup(log, { scopes: ['prompt'] });
  await assert.rejects(noRead.adapter.sync({ sessionId: 's1', workspaceId: 'ws-a' }, { signal: noRead.signal }), { code: 'permission_denied' });

  const { adapter, signal } = setup(log);
  await assert.rejects(adapter.sync({ sessionId: 's1', workspaceId: 'ws-b' }, { signal }), { code: 'workspace_mismatch' });
  await assert.rejects(adapter.sync({ sessionId: 's1' }, { signal }), { code: 'invalid_request' });
  await assert.rejects(adapter.sync({ sessionId: '', workspaceId: 'ws-a' }, { signal }), { code: 'invalid_request' });
});

test('sync rejects invalid afterSeq, limit and unknown params before any Host read', async () => {
  const log = buildLog([{ kind: 'user', text: 'hi' }]);
  const { adapter, requests, stateRequests, signal } = setup(log);
  const badParams: unknown[] = [
    { sessionId: 's1', workspaceId: 'ws-a', afterSeq: -1 },
    { sessionId: 's1', workspaceId: 'ws-a', afterSeq: 1.5 },
    { sessionId: 's1', workspaceId: 'ws-a', afterSeq: Number.NaN },
    { sessionId: 's1', workspaceId: 'ws-a', afterSeq: Number.POSITIVE_INFINITY },
    { sessionId: 's1', workspaceId: 'ws-a', afterSeq: Number.MAX_SAFE_INTEGER + 1 },
    { sessionId: 's1', workspaceId: 'ws-a', afterSeq: '5' },
    { sessionId: 's1', workspaceId: 'ws-a', afterSeq: null },
    { sessionId: 's1', workspaceId: 'ws-a', afterSeq: true },
    { sessionId: 's1', workspaceId: 'ws-a', limit: 0 },
    { sessionId: 's1', workspaceId: 'ws-a', limit: -1 },
    { sessionId: 's1', workspaceId: 'ws-a', limit: 201 },
    { sessionId: 's1', workspaceId: 'ws-a', limit: 1.5 },
    { sessionId: 's1', workspaceId: 'ws-a', limit: '50' },
    { sessionId: 's1', workspaceId: 'ws-a', limit: null },
    { sessionId: 's1', workspaceId: 'ws-a', limit: Number.NaN },
    { sessionId: 's1', workspaceId: 'ws-a', deviceId: 'dev-1' },
    { sessionId: 's1', workspaceId: 'ws-a', cursor: '3' },
    { sessionId: 's1', workspaceId: 'ws-a', throughSeq: 3 },
    { sessionId: 's1', workspaceId: 'ws-a', maxMessages: 10 },
    null,
    'sync',
    [],
  ];
  for (const params of badParams) {
    await assert.rejects(adapter.sync(params as never, { signal }), { code: 'invalid_request' });
  }
  assert.equal(requests.length, 0, 'invalid params must not reach Host events()');
  assert.equal(stateRequests.length, 0, 'invalid params must not read Host state()');

  assert.deepEqual(sessionSyncInput({ sessionId: 's1', workspaceId: 'ws-a' }), {
    sessionId: 's1', workspaceId: 'ws-a', limit: 100,
  });
  assert.deepEqual(sessionSyncInput({ sessionId: 's1', workspaceId: 'ws-a', afterSeq: 0, limit: 200 }), {
    sessionId: 's1', workspaceId: 'ws-a', afterSeq: 0, limit: 200,
  });
  assert.deepEqual(sessionSyncInput({ sessionId: 's1', workspaceId: 'ws-a', afterSeq: Number.MAX_SAFE_INTEGER }), {
    sessionId: 's1', workspaceId: 'ws-a', afterSeq: Number.MAX_SAFE_INTEGER, limit: 100,
  });
});

test('CommandHandler registers session.sync, validates afterSeq/limit strictly and leaves transcript routing intact', async () => {
  class FakeTransport implements MessageTransport {
    readonly connected = true;
    readonly sent: TransportEnvelope[] = [];
    send(envelope: TransportEnvelope): void { this.sent.push(envelope); }
  }
  const transport = new FakeTransport();
  const syncCalls: unknown[] = [];
  const transcriptCalls: unknown[] = [];
  const handler = new CommandHandler({
    transport,
    host: {
      async sync(params) {
        syncCalls.push(params);
        return { mode: 'delta', messages: [], throughSeq: 5, hasMore: false, projectionVersion: 1, active: false };
      },
      async transcript(params) {
        transcriptCalls.push(params);
        return { messages: [], hasMore: false, active: false };
      },
    },
  });

  const validCases: { params: Record<string, unknown>; expected: Record<string, unknown> }[] = [
    { params: { sessionId: 's1', workspaceId: 'ws-a' }, expected: { sessionId: 's1', workspaceId: 'ws-a', limit: 100 } },
    { params: { sessionId: 's1', workspaceId: 'ws-a', afterSeq: 0, limit: 1 }, expected: { sessionId: 's1', workspaceId: 'ws-a', afterSeq: 0, limit: 1 } },
    { params: { sessionId: 's1', workspaceId: 'ws-a', afterSeq: 42, limit: 200 }, expected: { sessionId: 's1', workspaceId: 'ws-a', afterSeq: 42, limit: 200 } },
  ];
  for (const [index, testCase] of validCases.entries()) {
    await handler.handle({ v: 1, type: 'command', requestId: `sync-ok-${index}`, method: 'session.sync', params: testCase.params });
  }
  assert.equal(syncCalls.length, 3);
  assert.deepEqual(syncCalls, validCases.map((item) => item.expected));
  assert.deepEqual(transport.sent[0], {
    v: 1, type: 'result', requestId: 'sync-ok-0',
    result: { mode: 'delta', messages: [], throughSeq: 5, hasMore: false, projectionVersion: 1, active: false },
  });

  const invalidParams: unknown[] = [
    { sessionId: 's1', workspaceId: 'ws-a', afterSeq: -1 },
    { sessionId: 's1', workspaceId: 'ws-a', afterSeq: 0.5 },
    { sessionId: 's1', workspaceId: 'ws-a', afterSeq: '10' },
    { sessionId: 's1', workspaceId: 'ws-a', afterSeq: null },
    { sessionId: 's1', workspaceId: 'ws-a', limit: 0 },
    { sessionId: 's1', workspaceId: 'ws-a', limit: 201 },
    { sessionId: 's1', workspaceId: 'ws-a', limit: 20.5 },
    { sessionId: 's1', workspaceId: 'ws-a', limit: '20' },
    { sessionId: 's1', workspaceId: 'ws-a', deviceId: 'spoof' },
    { sessionId: 's1' },
    { workspaceId: 'ws-a' },
  ];
  for (const [index, params] of invalidParams.entries()) {
    await handler.handle({ v: 1, type: 'command', requestId: `sync-bad-${index}`, method: 'session.sync', params: params as Record<string, unknown> });
  }
  assert.equal(syncCalls.length, 3, 'CommandHandler rejects invalid session.sync params before invoking Host adapter');
  for (let index = 0; index < invalidParams.length; index += 1) {
    const envelope = transport.sent[validCases.length + index];
    assert.equal(envelope?.type, 'error');
    assert.equal((envelope as { error?: { code?: string } })?.error?.code, 'invalid_request');
  }

  // Legacy session.transcript passes original params unchanged.
  await handler.handle({
    v: 1, type: 'command', requestId: 't-1', method: 'session.transcript',
    params: { sessionId: 's1', workspaceId: 'ws-a', limit: 30, cursor: '9' },
  });
  assert.deepEqual(transcriptCalls, [{ sessionId: 's1', workspaceId: 'ws-a', limit: 30, cursor: '9' }]);
});

test('legacy transcript output, budget trimming and running hints are unchanged alongside sync', async () => {
  const log = buildLog([
    { kind: 'user', text: 'q1', id: 'u1' },
    { kind: 'turn/start', turn: 1 },
    { kind: 'assistant', text: 'x'.repeat(4_000), id: 'a1' },
    { kind: 'call', callId: 'c1', name: 'bash', args: { command: 'echo secret=/work/a' } },
    { kind: 'result', callId: 'c1' },
    { kind: 'turn/end' },
    { kind: 'user', text: 'q2', id: 'u2', sourceKind: 'time-context' },
    { kind: 'assistant', text: 'tail answer', id: 'a2' },
  ]);
  // Transcript must still read without requiring workspaceId in params type, and pass cursor/limit as before.
  const { adapter, requests, signal } = setup(log, { running: true });
  const transcript = await adapter.transcript({ sessionId: 's1', limit: 8, cursor: '7' }, { signal });
  assert.deepEqual(Object.keys(transcript).sort(), ['active', 'hasMore', 'messages', 'turnEndSeq'].sort().concat(transcript.truncated ? ['truncated'] : [], transcript.turns ? ['turns'] : []));
  assert.equal(transcript.active, true, 'state.running=true overrides turn fold in legacy transcript');
  assert.equal('workspaceId' in transcript, false);
  assert.ok(!requests[0]?.throughSeq);
  assert.equal(requests[0]?.beforeSeq, 7);
  assert.equal(requests[0]?.maxMessages, 8);

  // Oversized windows cap wire bytes by paging whole older messages instead of cutting text.
  const bigLog = buildLog(Array.from({ length: 40 }, (_, index) => (
    index % 2 === 0
      ? { kind: 'assistant', text: `${index}:` + '字'.repeat(3_500), id: `big-${index}` } as Spec
      : { kind: 'other' } as Spec
  )));
  const big = setup(bigLog, { running: false });
  const bigTranscript = await big.adapter.transcript({ sessionId: 's1', workspaceId: 'ws-a', limit: 200 }, { signal });
  assert.ok(Buffer.byteLength(JSON.stringify(bigTranscript.messages)) <= 63 * 1024);
  assert.notEqual(bigTranscript.truncated, true, 'whole-message paging must not raise the text-truncated banner');
  assert.equal(bigTranscript.hasMore, true);
  assert.ok(bigTranscript.nextCursor);

  // Paging back with nextCursor must recover every earlier message verbatim (no lost chars).
  const seen = new Map<string, string>();
  let cursor: string | undefined = undefined;
  for (let page = 0; page < 6; page += 1) {
    const chunk = await big.adapter.transcript(
      { sessionId: 's1', workspaceId: 'ws-a', limit: 200, ...(cursor !== undefined ? { cursor } : {}) },
      { signal },
    );
    for (const item of chunk.messages) if (item.id.startsWith('big-')) seen.set(item.id, item.text);
    if (!chunk.hasMore || !chunk.nextCursor) break;
    cursor = chunk.nextCursor;
  }
  assert.equal(seen.size, 20, 'all 20 oversized messages are recoverable via paging');
  for (let index = 0; index < 40; index += 2) {
    assert.equal(seen.get(`big-${index}`), `${index}:` + '字'.repeat(3_500));
  }

  // Snapshot on the exact same Host page produces the identical message projection.
  const bigSync = await big.adapter.sync({ sessionId: 's1', workspaceId: 'ws-a', limit: 200 }, { signal });
  const bigTranscriptFresh = await big.adapter.transcript({ sessionId: 's1', workspaceId: 'ws-a', limit: 200 }, { signal });
  assert.deepEqual(bigSync.messages, bigTranscriptFresh.messages);
  assert.equal(bigSync.truncated, bigTranscriptFresh.truncated);
});

test('sessionMessageFetchInput enforces strict numeric types and bounds', () => {
  assert.deepEqual(
    sessionMessageFetchInput({ sessionId: 's1', workspaceId: 'ws-a', seq: 0 }),
    { sessionId: 's1', workspaceId: 'ws-a', seq: 0, offsetBytes: 0, limitBytes: 32_768 },
  );
  for (const bad of [
    { sessionId: 's1', workspaceId: 'ws-a', seq: '5' },
    { sessionId: 's1', workspaceId: 'ws-a', seq: true },
    { sessionId: 's1', workspaceId: 'ws-a', seq: -1 },
    { sessionId: 's1', workspaceId: 'ws-a', seq: 1, offsetBytes: '0' },
    { sessionId: 's1', workspaceId: 'ws-a', seq: 1, limitBytes: '1024' },
    { sessionId: 's1', workspaceId: 'ws-a', seq: 1, limitBytes: 512 },
    { sessionId: 's1', workspaceId: 'ws-a', seq: 1, limitBytes: 50_000 },
    { sessionId: 's1', workspaceId: 'ws-a', seq: 1, extra: 1 },
    { sessionId: 's1', seq: 1 },
  ]) {
    assert.throws(() => sessionMessageFetchInput(bad), (error: unknown) => (error as { code?: string }).code === 'invalid_request');
  }
});

test('sync afterSeq=0 treats anchor as exclusive persistent seq', async () => {
  const log = buildLog([
    { kind: 'user', text: 'zero message' }, // seq 0
    { kind: 'assistant', text: 'one reply', id: 'a-one' }, // seq 1
  ]);
  const { adapter, signal } = setup(log);
  const result = await adapter.sync({ sessionId: 's1', workspaceId: 'ws-a', afterSeq: 0, limit: 10 }, { signal });
  assertResultShape(result, 0);
  assert.equal(result.mode, 'delta');
  assert.deepEqual(result.messages.map((m) => m.seq), [1]);
  assert.equal(result.throughSeq, 1);
  assert.equal(result.hasMore, false);
});

test('sync end-to-end multi-page catch-up and live appends converge with real Host message-budget paging', async () => {
  // Deterministic pseudo-random log mixing tool steps, injected context and display messages.
  let seed = 42;
  const rand = (): number => {
    seed = (seed * 1_103_515_245 + 12_345) % 2_147_483_647;
    return seed / 2_147_483_647;
  };
  const makeTurn = (turn: number): Spec[] => {
    const specs: Spec[] = [{ kind: 'user', text: `question ${turn}`, id: `u-${turn}` }, { kind: 'turn/start', turn }];
    const steps = 1 + Math.floor(rand() * 4);
    for (let step = 0; step < steps; step += 1) {
      specs.push({ kind: 'call', callId: `t${turn}-s${step}`, name: 'bash', args: { command: `step-${step}` } });
      specs.push({ kind: 'other' }); // runtime/request metadata between call and result
      specs.push({ kind: 'result', callId: `t${turn}-s${step}` });
      if (rand() < 0.4) specs.push({ kind: 'user', text: 'injected clock', sourceKind: 'time-context' });
      if (rand() < 0.5) specs.push({ kind: 'assistant', text: `thinking out loud step ${step}`, id: `mid-${turn}-${step}` });
    }
    specs.push({ kind: 'assistant', text: `final answer ${turn}`, id: `a-${turn}` });
    specs.push({ kind: 'turn/end' });
    return specs;
  };
  const initialSpecs: Spec[] = [];
  for (let turn = 1; turn <= 30; turn += 1) initialSpecs.push(...makeTurn(turn));
  const log = buildLog(initialSpecs);

  const { adapter, signal, followCalls } = setup(log, {
    running: false,
    // Real DSH message-budget pagination (not record-budget).
    recordBudget: false,
  });

  const clientMessages = new Map<number, { role: string; text: string }>();
  let watermark: number | undefined;
  let baselineFloorSeq = 0;
  let historyCursor: string | undefined;

  // Round 0: cold-start snapshot; then live appends followed by forward delta catch-up.
  for (let round = 0; round < 5; round += 1) {
    let guard = 0;
    while (true) {
      guard += 1;
      assert.ok(guard < 500, 'forward catch-up loop terminates');
      const page = await adapter.sync({
        sessionId: 's1',
        workspaceId: 'ws-a',
        ...(watermark === undefined ? {} : { afterSeq: watermark }),
        limit: 3,
      }, { signal });
      assertResultShape(page, watermark);
      if (page.mode === 'snapshot') {
        // A snapshot realigns the baseline window; rebuild local cache view from snapshot window only.
        clientMessages.clear();
        baselineFloorSeq = page.messages[0]?.seq ?? 0;
        for (const message of page.messages) clientMessages.set(message.seq, { role: message.role, text: message.text });
        historyCursor = page.historyCursor;
      } else {
        for (const message of page.messages) clientMessages.set(message.seq, { role: message.role, text: message.text });
      }
      watermark = page.throughSeq;
      if (!page.hasMore) break;
    }

    // Older messages before baselineFloorSeq belong to backward history paging (historyCursor -> /messages).
    // Every message at or above baselineFloorSeq must be present and identical to full-window transcript projection.
    const full = await adapter.transcript({ sessionId: 's1', workspaceId: 'ws-a', limit: 200 }, { signal });
    for (const ref of full.messages) {
      if (ref.seq >= baselineFloorSeq && ref.seq <= watermark) {
        const cached = clientMessages.get(ref.seq);
        assert.ok(cached, `expected message seq ${ref.seq} present after sync convergence (round ${round})`);
        assert.equal(cached.role, ref.role, `role matches at seq ${ref.seq} (round ${round})`);
        assert.equal(cached.text, ref.text, `text matches at seq ${ref.seq} (round ${round})`);
      }
    }

    // Append two new live turns to the Session Log while keeping client cursor unchanged.
    const nextTurnBase = 31 + round * 2;
    const appended = buildLog([...Array.from({ length: log.length }, () => ({ kind: 'other' }) as Spec), ...makeTurn(nextTurnBase), ...makeTurn(nextTurnBase + 1)]);
    for (const record of appended.slice(log.length)) log.push(record);
  }

  assert.equal(historyCursor !== undefined, true);
  assert.equal(followCalls(), 0, 'never used assistant.stream/follow');
});

test('CommandHandler wired to HostSessionAdapter serves session.sync end to end', async () => {
  class FakeTransport implements MessageTransport {
    readonly connected = true;
    readonly sent: TransportEnvelope[] = [];
    send(envelope: TransportEnvelope): void { this.sent.push(envelope); }
  }
  const log = buildLog([
    { kind: 'user', text: 'ping', id: 'u1' },
    { kind: 'assistant', text: 'pong', id: 'a1' },
  ]);
  const { adapter } = setup(log);
  const transport = new FakeTransport();
  const handler = new CommandHandler({ transport, host: adapter });

  await handler.handle({
    v: 1, type: 'command', requestId: 'e2e-sync-1', method: 'session.sync',
    params: { sessionId: 's1', workspaceId: 'ws-a', limit: 50 },
  });
  const first = transport.sent[0] as { type: string; result?: Record<string, unknown> };
  assert.equal(first.type, 'result');
  assert.equal(first.result?.mode, 'snapshot');
  assert.equal(first.result?.throughSeq, 1);
  assert.equal('sessionId' in (first.result ?? {}), false);

  await handler.handle({
    v: 1, type: 'command', requestId: 'e2e-sync-2', method: 'session.sync',
    params: { sessionId: 's1', workspaceId: 'ws-a', afterSeq: 0, limit: 50 },
  });
  const second = transport.sent[1] as { type: string; result?: { mode?: string; throughSeq?: number; messages?: { seq: number }[] } };
  assert.equal(second.type, 'result');
  assert.equal(second.result?.mode, 'delta');
  assert.equal(second.result?.throughSeq, 1);
  assert.deepEqual(second.result?.messages?.map((m) => m.seq), [1]);
});

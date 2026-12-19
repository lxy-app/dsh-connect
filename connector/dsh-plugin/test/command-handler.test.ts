import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { CommandHandler } from '../src/lib/command-handler.js';
import type { CommandContext } from '../src/lib/command-handler.js';
import type { MessageTransport, TransportEnvelope } from '../src/types.js';

type SentMessage = TransportEnvelope & {
  result?: { accepted?: boolean };
  error?: { code?: string; retryable?: boolean };
};

class FakeTransport implements MessageTransport {
  readonly connected = true;
  readonly sent: SentMessage[] = [];

  send(message: TransportEnvelope): void {
    this.sent.push(message as SentMessage);
  }
}

test('routes Host calls with requestId and AbortSignal', async () => {
  const transport = new FakeTransport();
  let received: { params: unknown; context: CommandContext } | undefined;
  const handler = new CommandHandler({
    transport,
    host: {
      async list(params, context) {
        received = { params, context };
        return { sessions: [{ id: 'session-1' }] };
      },
    },
  });
  await handler.handle({
    v: 1, type: 'command', requestId: 'req-1', method: 'session.list', params: { deviceId: 'dev-1' },
  });
  assert.ok(received);
  assert.equal(received.context.requestId, 'req-1');
  assert.equal(received.context.signal instanceof AbortSignal, true);
  assert.deepEqual(transport.sent[0], {
    v: 1,
    type: 'result',
    requestId: 'req-1',
    result: { sessions: [{ id: 'session-1' }] },
  });
});

test('routes generated expert directory and one-message prompt commands', async () => {
  const transport = new FakeTransport();
  const calls: string[] = [];
  const handler = new CommandHandler({
    transport,
    host: {
      async 'expert.generated.list'(params) {
        calls.push(`list:${String(params.workspaceId)}`);
        return { experts: [], unavailableCount: 0 };
      },
      async 'generated-expert.prompt'(params) {
        calls.push(`prompt:${(params.expert as { name: string }).name}`);
        return { accepted: true };
      },
    },
  });
  await handler.handle({
    v: 1, type: 'command', requestId: 'req-expert-list',
    method: 'expert.generated.list', params: { workspaceId: 'ws-1' },
  });
  await handler.handle({
    v: 1, type: 'command', requestId: 'req-expert-prompt',
    method: 'session.generated-expert.prompt',
    params: {
      sessionId: 's1', workspaceId: 'ws-1', mode: 'queue',
      content: [{ type: 'text', text: '请审查' }],
      expert: { name: 'code-reviewer', revision: 'a'.repeat(64) },
    },
  });
  assert.deepEqual(calls, ['list:ws-1', 'prompt:code-reviewer']);
  assert.equal(transport.sent[0]?.type, 'result');
  assert.equal(transport.sent[1]?.type, 'result');
});

test('session.list records received, Host duration and result without private command or session data', async () => {
  const transport = new FakeTransport();
  const logs: string[] = [];
  const secret = 'token-PRIVATE-abc';
  const path = '/private/desk/sessions';
  const handler = new CommandHandler({
    transport,
    logger: { info: (message) => { logs.push(message); } },
    host: { async list() { return { sessions: [{ title: 'private-conversation', path }] }; } },
  });
  const command = {
    v: 1, type: 'command', method: 'session.list', requestId: secret,
    params: { cursor: path, workspaceId: secret },
  };
  await handler.handle(command);
  await handler.handle(command); // cached response must not claim another Host invocation
  assert.equal(transport.sent[0]?.type, 'result');
  assert.equal(transport.sent[1]?.type, 'result');
  const requestHash = createHash('sha256').update(secret).digest('hex').slice(0, 16);
  const responseBytes = Buffer.byteLength(JSON.stringify(transport.sent[0]));
  assert.deepEqual(logs.map((line) => line.replace(/elapsedMs=\d+/, 'elapsedMs=N')),
    [
      `DSH Connect session.list trace=1 requestHash=${requestHash} command_received`,
      `DSH Connect session.list trace=1 requestHash=${requestHash} host_started`,
      `DSH Connect session.list trace=1 requestHash=${requestHash} host_finished outcome=success elapsedMs=N`,
      `DSH Connect session.list trace=1 requestHash=${requestHash} response_constructed outcome=success`,
      `DSH Connect session.list trace=1 requestHash=${requestHash} response_bytes value=${responseBytes}`,
      `DSH Connect session.list trace=1 requestHash=${requestHash} send_queued`,
      `DSH Connect session.list trace=2 requestHash=${requestHash} command_received`,
      `DSH Connect session.list trace=2 requestHash=${requestHash} response_constructed outcome=success`,
      `DSH Connect session.list trace=2 requestHash=${requestHash} response_bytes value=${responseBytes}`,
      `DSH Connect session.list trace=2 requestHash=${requestHash} send_queued`,
    ]);
  assert.equal(logs.join('\n').includes(secret), false);
  assert.equal(logs.join('\n').includes(path), false);
  assert.equal(logs.join('\n').includes('private-conversation'), false);
});

test('session.list timeout logs a fixed category while preserving AbortSignal and response', async () => {
  const transport = new FakeTransport();
  const logs: string[] = [];
  let receivedSignal: AbortSignal | undefined;
  const handler = new CommandHandler({
    transport,
    maxTimeoutMs: 5,
    logger: { info: (message) => { logs.push(message); } },
    host: {
      list(_params, { signal }) {
        receivedSignal = signal;
        return new Promise((_resolve, reject) => {
          signal.addEventListener('abort', () => reject(signal.reason), { once: true });
        });
      },
    },
  });
  await handler.handle({ v: 1, type: 'command', requestId: '/private/token', method: 'session.list' });
  assert.equal(receivedSignal?.aborted, true);
  assert.equal(transport.sent[0]?.error?.code, 'command_timeout');
  assert.equal(logs.length, 6);
  assert.match(logs[2] ?? '', /host_timeout pending=true elapsedMs=\d+$/);
  assert.match(logs[3] ?? '', /host_finished outcome=error category=timeout elapsedMs=\d+$/);
  assert.match(logs[4] ?? '', /response_constructed outcome=error category=timeout$/);
  assert.match(logs[5] ?? '', /send_queued$/);
  assert.equal(logs.join('\n').includes('/private/token'), false);
});

test('session.list marks Host still pending at timeout without claiming it finished', async () => {
  const transport = new FakeTransport();
  const logs: string[] = [];
  let rejectHost: ((reason: unknown) => void) | undefined;
  let hostSignal: AbortSignal | undefined;
  const handler = new CommandHandler({
    transport,
    maxTimeoutMs: 5,
    logger: { info: (message) => { logs.push(message); } },
    host: {
      list(_params, { signal }) {
        hostSignal = signal;
        return new Promise((_resolve, reject) => { rejectHost = reject; });
      },
    },
  });
  const pending = handler.handle({ v: 1, type: 'command', requestId: 'pending-host', method: 'session.list' });
  await new Promise<void>((resolve) => setTimeout(resolve, 15));
  assert.equal(hostSignal?.aborted, true);
  assert.ok(logs.some((line) => /host_timeout pending=true elapsedMs=\d+$/.test(line)));
  assert.equal(logs.some((line) => line.includes('host_finished')), false);
  assert.equal(transport.sent.length, 0); // existing AbortSignal behavior: no forced Host race
  assert.ok(rejectHost);
  rejectHost(hostSignal.reason);
  await pending;
  assert.equal(transport.sent[0]?.error?.code, 'command_timeout');
});

test('session.list Host failures and throwing logger do not leak or alter the protocol outcome', async () => {
  const transport = new FakeTransport();
  const logs: string[] = [];
  const sensitive = '/private/token-from-host';
  const hostError = Object.assign(new Error(sensitive), { code: sensitive });
  const handler = new CommandHandler({
    transport,
    logger: { info(message) { logs.push(message); throw new Error('logger failure'); } },
    host: { list() { throw hostError; } },
  });
  await handler.handle({ v: 1, type: 'command', requestId: sensitive, method: 'session.list' });
  assert.equal(transport.sent[0]?.type, 'error');
  assert.equal(transport.sent[0]?.error?.code, sensitive); // unchanged wire semantics
  assert.equal(logs.length, 5);
  assert.match(logs[2] ?? '', /host_finished outcome=error category=host elapsedMs=\d+$/);
  assert.match(logs[3] ?? '', /response_constructed outcome=error category=host$/);
  assert.match(logs[4] ?? '', /send_queued$/);
  assert.equal(logs.join('\n').includes(sensitive), false);
});

test('oversized session.list result sends a small error instead of leaving Server waiting', async () => {
  const logs: string[] = [];
  const sent: TransportEnvelope[] = [];
  const transport: MessageTransport = {
    connected: true,
    send(message) {
      if (Buffer.byteLength(JSON.stringify(message)) > 64 * 1024) {
        throw Object.assign(new Error('frame too large'), { code: 'payload_too_large' });
      }
      sent.push(message);
    },
  };
  const handler = new CommandHandler({
    transport,
    logger: { info: (message) => { logs.push(message); } },
    host: { async list() {
      return { sessions: Array.from({ length: 400 }, (_, index) => ({ id: `s${index}`, title: 'X'.repeat(200) })) };
    } },
  });
  await handler.handle({ v: 1, type: 'command', method: 'session.list', requestId: 'large-result' });
  assert.deepEqual(sent, [{
    v: 1, type: 'error', requestId: 'large-result',
    error: { code: 'payload_too_large', message: 'Session list exceeds the Connector frame limit', retryable: false },
  }]);
  assert.ok(logs.some((line) => /response_bytes value=(\d+)$/.test(line) && Number(/response_bytes value=(\d+)$/.exec(line)?.[1]) > 64 * 1024));
  assert.ok(logs.some((line) => /send_failed category=payload_too_large$/.test(line)));
  assert.ok(logs.some((line) => /host_finished outcome=success elapsedMs=\d+$/.test(line)));
});

test('session.list invalid timeout is classified without claiming a Host call', async () => {
  const transport = new FakeTransport();
  const logs: string[] = [];
  const handler = new CommandHandler({
    transport,
    maxTimeoutMs: 5,
    logger: { info: (message) => { logs.push(message); } },
    host: { list() { throw new Error('Host must not be called'); } },
  });
  await handler.handle({ v: 1, type: 'command', requestId: 'invalid-timeout', method: 'session.list', timeoutMs: 6 });
  assert.equal(transport.sent[0]?.error?.code, 'invalid_request');
  const requestHash = createHash('sha256').update('invalid-timeout').digest('hex').slice(0, 16);
  assert.deepEqual(logs, [
    `DSH Connect session.list trace=1 requestHash=${requestHash} command_received`,
    `DSH Connect session.list trace=1 requestHash=${requestHash} response_constructed outcome=error category=request`,
    `DSH Connect session.list trace=1 requestHash=${requestHash} send_queued`,
  ]);
});

test('the same prompt requestId reaches Host exactly once', async () => {
  const transport = new FakeTransport();
  let calls = 0;
  const host = { async prompt() { calls += 1; return { accepted: true }; } };
  const handler = new CommandHandler({ transport, host });
  const command = { v: 1, type: 'command', requestId: 'req-2', method: 'session.prompt' };
  await Promise.all([handler.handle(command), handler.handle(command)]);
  await handler.handle(command);
  assert.equal(calls, 1);
  assert.equal(transport.sent.length, 3);
  assert.ok(transport.sent.every((message) => message.result?.accepted));
});

test('model commands route to Host and selection retries keep one stable outcome', async () => {
  const transport = new FakeTransport();
  let catalogCalls = 0;
  let selectCalls = 0;
  const handler = new CommandHandler({
    transport,
    host: {
      async 'model.catalog'() { catalogCalls += 1; return { effective: { provider: 'deepseek', model: 'chat' } }; },
      async 'model.select'(params) {
        selectCalls += 1;
        return { selected: { provider: params.provider, model: params.model, reasoningEffort: params.reasoningEffort } };
      },
    },
  });
  await handler.handle({ v: 1, type: 'command', requestId: 'catalog-1', method: 'session.model.catalog' });
  const command = {
    v: 1 as const,
    type: 'command' as const,
    requestId: 'model-command-1',
    method: 'session.model.select',
    params: { sessionId: 's1', workspaceId: 'ws-1', provider: 'deepseek', model: 'reasoner', reasoningEffort: 'high' },
  };
  await Promise.all([handler.handle(command), handler.handle(command)]);
  assert.equal(catalogCalls, 1);
  assert.equal(selectCalls, 1);
  assert.equal(transport.sent[2]?.result !== undefined, true);
});

test('session.preset.get is allowlisted and routes its exact params to Host', async () => {
  const transport = new FakeTransport();
  let received: { params: unknown; requestId: string; signal: AbortSignal } | undefined;
  const handler = new CommandHandler({
    transport,
    host: {
      async 'preset.get'(params, context) {
        received = { params, requestId: context.requestId, signal: context.signal };
        return { sessionId: params.sessionId, workspaceId: params.workspaceId, agentPreset: 'cordis', status: 'ready' };
      },
    },
  });
  await handler.handle({
    v: 1, type: 'command', requestId: 'preset-1', method: 'session.preset.get',
    params: { sessionId: 's1', workspaceId: 'ws-1' },
  });
  assert.ok(received);
  assert.deepEqual(received.params, { sessionId: 's1', workspaceId: 'ws-1' });
  assert.equal(received.requestId, 'preset-1');
  assert.equal(received.signal instanceof AbortSignal, true);
  assert.deepEqual(transport.sent[0]?.result, {
    sessionId: 's1', workspaceId: 'ws-1', agentPreset: 'cordis', status: 'ready',
  });
});

test('the same requestId with different params returns idempotency_conflict', async () => {
  const transport = new FakeTransport();
  let calls = 0;
  const handler = new CommandHandler({
    transport,
    host: { async cancel(params) { calls += 1; return { accepted: true, sessionId: params.sessionId }; } },
  });
  await handler.handle({
    v: 1, type: 'command', requestId: 'req-conflict', method: 'session.cancel', params: { sessionId: 's1' },
  });
  await handler.handle({
    v: 1, type: 'command', requestId: 'req-conflict', method: 'session.cancel', params: { sessionId: 's2' },
  });
  assert.equal(calls, 1);
  assert.equal(transport.sent[1]?.error?.code, 'idempotency_conflict');
});

test('equivalent params with different key order share the cached outcome', async () => {
  const transport = new FakeTransport();
  let calls = 0;
  const handler = new CommandHandler({
    transport,
    host: { async list() { calls += 1; return { sessions: [] }; } },
  });
  await handler.handle({ v: 1, type: 'command', requestId: 'req-order', method: 'session.list', params: { a: 1, b: 2 } });
  await handler.handle({ v: 1, type: 'command', requestId: 'req-order', method: 'session.list', params: { b: 2, a: 1 } });
  assert.equal(calls, 1);
  assert.equal(transport.sent[1]?.type, 'result');
});

test('timeout aborts Host invocation and returns a stable error', async () => {
  const transport = new FakeTransport();
  const handler = new CommandHandler({
    transport,
    maxTimeoutMs: 5,
    host: {
      prompt(_params, { signal }) {
        return new Promise((_resolve, reject) => {
          signal.addEventListener('abort', () => reject(signal.reason), { once: true });
        });
      },
    },
  });
  await handler.handle({ v: 1, type: 'command', requestId: 'req-3', method: 'session.prompt' });
  assert.equal(transport.sent[0]?.error?.code, 'command_timeout');
  assert.equal(transport.sent[0]?.error?.retryable, false);
});

test('a lost response does not replace a completed Host outcome with an offline error', async () => {
  const offline = Object.assign(new Error('offline'), { code: 'connector_offline' });
  const transport: MessageTransport = {
    connected: true,
    send() { throw offline; },
  };
  let calls = 0;
  const handler = new CommandHandler({ transport, host: { async prompt() { calls += 1; return { accepted: true }; } } });
  await assert.doesNotReject(handler.handle({
    v: 1, type: 'command', requestId: 'req-5', method: 'session.prompt',
  }));
  assert.equal(calls, 1);
});

test('feedback commands are allowlisted and mutations share the requestId outcome cache', async () => {
  const transport = new FakeTransport();
  const calls: string[] = [];
  const handler = new CommandHandler({
    transport,
    host: {
      async 'feedback.list'() { calls.push('list'); return { items: [] }; },
      async 'feedback.put'() { calls.push('put'); return { messageId: 'm1', rating: 'positive', version: 'v1', createdAt: 1, updatedAt: 1 }; },
      async 'feedback.delete'() { calls.push('delete'); return { absent: true }; },
    },
  });
  await handler.handle({ v: 1, type: 'command', requestId: 'feedback-list', method: 'session.feedback.list', params: { sessionId: 's1', workspaceId: 'ws1' } });
  const put = { v: 1 as const, type: 'command' as const, requestId: 'feedback-put', method: 'session.feedback.put', params: { sessionId: 's1', workspaceId: 'ws1', messageId: 'm1', rating: 'positive', ifVersion: null } };
  await Promise.all([handler.handle(put), handler.handle(put)]);
  await handler.handle(put);
  await handler.handle({ v: 1, type: 'command', requestId: 'feedback-delete', method: 'session.feedback.delete', params: { sessionId: 's1', workspaceId: 'ws1', messageId: 'm1', ifVersion: 'v1' } });
  assert.deepEqual(calls, ['list', 'put', 'delete']);
  assert.equal(transport.sent.some((message) => message.error !== undefined), false);
});

test('expert commands use dedicated adapter and retain requestId outcome', async () => {
  const transport = new FakeTransport(); const calls: string[] = [];
  const handler = new CommandHandler({ transport, host: {}, experts: {
    async 'expert.local.list'() { calls.push('list'); return { experts: [] }; },
    async 'session.expert.get'() { calls.push('get'); return { sessionId: 's1', workspaceId: 'ws1', status: 'ready' }; },
    async 'session.expert.prompt'(_params, context) { calls.push('prompt'); return { sessionId: 's1', requestId: context.requestId, status: 'accepted' }; },
  } });
  const prompt = { v: 1 as const, type: 'command' as const, requestId: 'expert1', method: 'session.expert.prompt',
    params: { sessionId: 's1', workspaceId: 'ws1', mode: 'queue', content: [{ type: 'text', text: 'run' }], expertSelection: null, clearExpert: true } };
  await Promise.all([handler.handle(prompt), handler.handle(prompt)]);
  await handler.handle({ v: 1, type: 'command', requestId: 'list1', method: 'expert.local.list', params: { workspaceId: 'ws1' } });
  await handler.handle({ v: 1, type: 'command', requestId: 'get1', method: 'session.expert.get', params: { sessionId: 's1', workspaceId: 'ws1' } });
  assert.deepEqual(calls, ['prompt', 'list', 'get']);
});

test('CommandHandler re-enters Host after expert post-flush unknown and recovers the original id', async () => {
  const transport = new FakeTransport(); let pending = false; let calls = 0;
  const handler = new CommandHandler({ transport, host: {}, experts: {
    async 'session.expert.prompt'(_params, context) {
      calls += 1;
      if (!pending) { pending = true; throw Object.assign(new Error('post-steer flush failed'), { code: 'outcome_unknown' }); }
      assert.equal(pending, true);
      return { sessionId: 's1', requestId: context.requestId, status: 'accepted' };
    },
  } });
  const command = { v: 1 as const, type: 'command' as const, requestId: 'recover-flush', method: 'session.expert.prompt',
    params: { sessionId: 's1', workspaceId: 'ws1', mode: 'queue', content: [{ type: 'text', text: 'same' }], expertSelection: null, clearExpert: true } };
  await handler.handle(command); await handler.handle(command);
  assert.equal(calls, 2);
  assert.equal(transport.sent[0]?.error?.code, 'outcome_unknown');
  assert.deepEqual(transport.sent[1]?.result, { sessionId: 's1', requestId: 'recover-flush', status: 'accepted' });
});

test('expert prompt never falls back to ordinary Host prompt', async () => {
  const transport = new FakeTransport();
  const handler = new CommandHandler({ transport, host: { async prompt() { throw new Error('must not run'); } } });
  await handler.handle({ v: 1, type: 'command', requestId: 'old-expert', method: 'session.expert.prompt', params: {} });
  assert.equal(transport.sent[0]?.error?.code, 'method_not_found');
});

test('unknown methods fail without reaching Host', async () => {
  const transport = new FakeTransport();
  const handler = new CommandHandler({ transport, host: {} });
  await handler.handle({ v: 1, type: 'command', requestId: 'req-4', method: 'shell.exec' });
  assert.equal(transport.sent[0]?.error?.code, 'method_not_found');
});

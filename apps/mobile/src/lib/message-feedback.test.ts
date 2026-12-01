import assert from 'node:assert/strict';
import test from 'node:test';

import {
  INITIAL_MESSAGE_FEEDBACK_STATE,
  MESSAGE_FEEDBACK_CATEGORIES,
  MessageFeedbackController,
  isMessageFeedbackCapabilityError,
  isUncertainMessageFeedbackResult,
  normalizeMessageFeedbackNote,
  readMobileMessageFeedback,
  readMobileMessageFeedbackList,
  type MessageFeedbackClient,
} from '@shared/lib/message-feedback';
import type { MobileMessageFeedback } from '@shared/types/mobile';

const positive: MobileMessageFeedback = {
  messageId: 'msg-final', rating: 'positive', category: 'task-result', note: '准确', version: 'v1', createdAt: 1, updatedAt: 1,
};

function client(overrides: Partial<MessageFeedbackClient> = {}): MessageFeedbackClient {
  return {
    list: async () => [],
    put: async (messageId, input) => ({
      messageId, rating: input.rating, category: input.category, note: input.note,
      version: 'v1', createdAt: 1, updatedAt: 1,
    }),
    delete: async () => undefined,
    ...overrides,
  };
}

test('feedback categories and parser preserve the DSH contract', () => {
  assert.deepEqual(MESSAGE_FEEDBACK_CATEGORIES.map((item) => item.id), [
    'task-result', 'instruction-following', 'product-interaction', 'service-stability',
    'resource-cost', 'security-privacy-permission', 'other',
  ]);
  assert.equal(normalizeMessageFeedbackNote('  \n '), undefined);
  assert.equal(normalizeMessageFeedbackNote('  具体原因  '), '具体原因');
  assert.deepEqual(readMobileMessageFeedback(positive), positive);
  assert.deepEqual(readMobileMessageFeedbackList({ items: [positive] }), [positive]);
  assert.equal(readMobileMessageFeedback({ ...positive, messageId: '' }), null);
  assert.equal(readMobileMessageFeedback({ ...positive, category: 'unknown' }), null);
  assert.equal(readMobileMessageFeedbackList({ items: [{ ...positive, updatedAt: '1' }] }), null);
  assert.equal(isMessageFeedbackCapabilityError({ code: 'method_not_supported' }), true);
  assert.equal(isMessageFeedbackCapabilityError({ code: 'forbidden' }), true);
  assert.equal(isMessageFeedbackCapabilityError({ code: 'conflict' }), false);
  assert.equal(isUncertainMessageFeedbackResult({ code: 'invalid_response', status: 200 }), true);
  assert.equal(isUncertainMessageFeedbackResult({ code: 'invalid_request', status: 400 }), false);
});

test('put omits blank note, uses final message id and updates the authoritative version', async () => {
  const writes: { messageId: string; input: Record<string, unknown> }[] = [];
  const controller = new MessageFeedbackController(client({
    put: async (messageId, input) => {
      writes.push({ messageId, input: { ...input } });
      return { messageId, rating: input.rating, version: 'v2', createdAt: 1, updatedAt: 2 };
    },
  }), () => 'mfb-stable', () => undefined);
  await controller.load();
  const result = await controller.put({ messageId: 'msg-final', rating: 'negative', note: '  ' });
  assert.equal(result.ok, true);
  assert.deepEqual(writes, [{
    messageId: 'msg-final',
    input: { requestId: 'mfb-stable', rating: 'negative', ifVersion: null },
  }]);
  assert.equal(controller.snapshot.items['msg-final']?.version, 'v2');
});

test('conflict rereads the authoritative list and uses a new requestId for the changed version', async () => {
  let requestSequence = 0;
  let listCalls = 0;
  const writes: { requestId: string; ifVersion: string | null }[] = [];
  const controller = new MessageFeedbackController(client({
    list: async () => {
      listCalls += 1;
      return listCalls === 1 ? [positive] : [{ ...positive, version: 'v2' }];
    },
    put: async (_messageId, input) => {
      writes.push({ requestId: input.requestId, ifVersion: input.ifVersion });
      if (writes.length === 1) throw { code: 'conflict', status: 409 };
      return { messageId: 'msg-final', rating: input.rating, category: input.category, note: input.note, version: 'v3', createdAt: 1, updatedAt: 3 };
    },
  }), () => `mfb-${++requestSequence}`, () => undefined);
  await controller.load();
  const draft = { messageId: 'msg-final', rating: 'negative' as const, category: 'task-result' as const, note: ' 不符合指令 ' };
  assert.equal((await controller.put(draft)).ok, false);
  assert.equal(listCalls, 2);
  assert.equal(controller.snapshot.items['msg-final']?.version, 'v2');
  assert.equal((await controller.put(draft)).ok, true);
  assert.deepEqual(writes, [
    { requestId: 'mfb-1', ifVersion: 'v1' },
    { requestId: 'mfb-2', ifVersion: 'v2' },
  ]);
  assert.equal(requestSequence, 2);
});

test('uncertain put retry preserves requestId when the observed version is unchanged', async () => {
  const writes: { requestId: string; ifVersion: string | null }[] = [];
  const controller = new MessageFeedbackController(client({
    list: async () => [positive],
    put: async (_messageId, input) => {
      writes.push({ requestId: input.requestId, ifVersion: input.ifVersion });
      if (writes.length === 1) throw { code: 'network_error', status: 0, retryable: true };
      return { ...positive, rating: input.rating, version: 'v2', updatedAt: 2 };
    },
  }), () => 'mfb-put-stable', () => undefined);
  await controller.load();
  assert.equal((await controller.put({ messageId: 'msg-final', rating: 'negative', note: '' })).ok, false);
  assert.equal((await controller.put({ messageId: 'msg-final', rating: 'negative', note: '' })).ok, true);
  assert.deepEqual(writes, [
    { requestId: 'mfb-put-stable', ifVersion: 'v1' },
    { requestId: 'mfb-put-stable', ifVersion: 'v1' },
  ]);
});

test('uncertain delete rereads before retry and never mints a second requestId', async () => {
  const deletes: { requestId: string; ifVersion: string }[] = [];
  let listCalls = 0;
  const controller = new MessageFeedbackController(client({
    list: async () => { listCalls += 1; return [positive]; },
    delete: async (_messageId, input) => {
      deletes.push(input);
      if (deletes.length === 1) throw { code: 'network_error', status: 0, retryable: true };
    },
  }), () => 'mfb-delete', () => undefined);
  await controller.load();
  assert.equal((await controller.delete('msg-final')).ok, false);
  assert.equal(listCalls, 2);
  assert.equal((await controller.delete('msg-final')).ok, true);
  assert.deepEqual(deletes, [
    { requestId: 'mfb-delete', ifVersion: 'v1' },
    { requestId: 'mfb-delete', ifVersion: 'v1' },
  ]);
  assert.equal(controller.snapshot.items['msg-final'], undefined);
});

test('capability failure and in-flight mutations fail closed without local success', async () => {
  const unsupported = new MessageFeedbackController(client({
    list: async () => { throw { code: 'method_not_found', status: 404 }; },
  }), () => 'unused', () => undefined);
  assert.equal(await unsupported.load(), false);
  assert.equal(unsupported.snapshot.status, 'unavailable');
  assert.deepEqual(await unsupported.put({ messageId: 'msg-final', rating: 'positive', note: '' }), {
    ok: false, kind: 'put', reason: 'unavailable', refreshed: false,
  });

  let finish: ((item: MobileMessageFeedback) => void) | undefined;
  const states: string[] = [];
  const busy = new MessageFeedbackController(client({
    list: async () => [positive],
    put: (_messageId, input) => new Promise((resolve) => {
      finish = (item) => resolve(item);
      states.push(input.requestId);
    }),
  }), () => 'mfb-busy', () => undefined);
  await busy.load();
  const pending = busy.put({ messageId: 'msg-final', rating: 'negative', note: '' });
  assert.equal(busy.snapshot.busyId, 'msg-final');
  const conflicting = await busy.delete('msg-final');
  assert.equal(conflicting.ok, false);
  if (!conflicting.ok) assert.equal(conflicting.reason, 'busy');
  finish?.(positive);
  await pending;
  assert.equal(busy.snapshot.busyId, null);
  assert.deepEqual(states, ['mfb-busy']);
});

test('initial shared state does not expose array indexes as feedback identity', () => {
  assert.deepEqual(INITIAL_MESSAGE_FEEDBACK_STATE.items, {});
  assert.equal(INITIAL_MESSAGE_FEEDBACK_STATE.busyId, null);
});

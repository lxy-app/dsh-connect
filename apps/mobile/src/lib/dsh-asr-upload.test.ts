import assert from 'node:assert/strict';
import test from 'node:test';
import { DshAsrUploadSession, DSH_ASR_CHUNK_BYTES, type DshAsrUploadTransport } from '@shared/lib/dsh-asr-upload';

function transport(overrides: Partial<DshAsrUploadTransport> = {}) {
  const calls: string[] = [];
  const uploaded: { seq: number; bytes: number }[] = [];
  const api: DshAsrUploadTransport = {
    start: async () => {
      calls.push('start');
      return { uploadId: 'upload-1', maxChunkBytes: DSH_ASR_CHUNK_BYTES, maxPcmBytes: 128_000, maxDurationSeconds: 4 };
    },
    upload: async (_uploadId, seq, pcm) => {
      calls.push(`chunk:${seq}`);
      uploaded.push({ seq, bytes: pcm.byteLength });
    },
    finish: async (_uploadId, requestId) => {
      calls.push(`finish:${requestId}`);
      return '最终文本';
    },
    cancel: async () => { calls.push('cancel'); },
    ...overrides,
  };
  return { api, calls, uploaded };
}

test('DSH ASR upload packetizes in order and finalizes once with a stable requestId', async () => {
  const { api, calls, uploaded } = transport();
  const session = new DshAsrUploadSession(api, 'finish-1');
  await session.start();
  session.push(new Uint8Array(DSH_ASR_CHUNK_BYTES + 12));
  const [first, second] = await Promise.all([session.finish(), session.finish()]);
  assert.equal(first, '最终文本');
  assert.equal(second, '最终文本');
  assert.deepEqual(uploaded, [{ seq: 0, bytes: DSH_ASR_CHUNK_BYTES }, { seq: 1, bytes: 12 }]);
  assert.deepEqual(calls, ['start', 'chunk:0', 'chunk:1', 'finish:finish-1']);
});

test('DSH ASR upload rejects oversized recordings before paid finalization', async () => {
  const { api, calls } = transport();
  const session = new DshAsrUploadSession(api, 'finish-1');
  await session.start();
  session.push(new Uint8Array(64_000));
  assert.throws(() => session.push(new Uint8Array(64_002)), /上限/);
  await session.cancel();
  assert.equal(calls.includes('finish:finish-1'), false);
});

test('DSH ASR cancellation aborts capture and suppresses late completion', async () => {
  let finishCalled = false;
  const { api, calls } = transport({
    finish: async () => { finishCalled = true; return '不应出现'; },
  });
  const session = new DshAsrUploadSession(api, 'finish-1');
  await session.start();
  session.push(new Uint8Array(20));
  await session.cancel();
  await assert.rejects(session.finish(), /取消/);
  assert.equal(finishCalled, false);
  assert.deepEqual(calls.at(-1), 'cancel');
});

test('DSH ASR propagates chunk failure and never retries paid finalization', async () => {
  let finishes = 0;
  const { api } = transport({
    upload: async () => { throw new Error('chunk failed'); },
    finish: async () => { finishes += 1; return 'bad'; },
  });
  const session = new DshAsrUploadSession(api, 'finish-1');
  await session.start();
  session.push(new Uint8Array(20));
  await assert.rejects(session.finish(), /chunk failed/);
  await assert.rejects(session.finish(), /chunk failed/);
  assert.equal(finishes, 0);
});

test('DSH ASR discards a provider transcript that arrives after cancellation', async () => {
  let resolveTranscript: ((text: string) => void) | undefined;
  const { api } = transport({
    finish: async () => await new Promise<string>((resolve) => { resolveTranscript = resolve; }),
  });
  const session = new DshAsrUploadSession(api, 'finish-1');
  await session.start();
  session.push(new Uint8Array(20));
  const finishing = session.finish();
  await new Promise<void>((resolve) => setImmediate(resolve));
  await session.cancel();
  resolveTranscript?.('迟到的识别结果');
  await assert.rejects(finishing, /取消/);
});

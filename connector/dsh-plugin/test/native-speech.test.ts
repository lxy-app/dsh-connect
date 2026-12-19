import assert from 'node:assert/strict';
import test from 'node:test';
import type { HostReadAloud, HostReadingPlan, HostSpeechCatalog, HostSpeechController } from '../src/host-api.js';
import type { CommandContext } from '../src/lib/command-handler.js';
import { NativeSpeechBridge } from '../src/lib/native-speech.js';
import { WorkspacePolicy } from '../src/lib/workspace-policy.js';

const catalog: HostSpeechCatalog = {
  providers: [{ id: 'deepseek-asr', name: 'DeepSeek', location: 'cloud', languages: ['auto'], preparation: { phase: 'ready' } }],
  selection: { providerId: 'deepseek-asr', language: 'auto' },
  maxAudioBytes: 4 * 1024 * 1024,
  maxDurationSeconds: 120,
};

function context(): CommandContext {
  return { requestId: 'req-speech', signal: new AbortController().signal };
}

function bridge(options: {
  transcribe?: HostSpeechController['transcribe'];
  readAloud?: HostReadAloud;
  authorizeSession?: (sessionId: string, workspaceId: string) => Promise<string>;
} = {}): NativeSpeechBridge {
  return new NativeSpeechBridge({
    policy: new WorkspacePolicy({ workspaces: [{ id: 'ws-1' }], scopes: ['speech'] }),
    speechController: {
      catalog: () => catalog,
      transcribe: options.transcribe ?? (async () => ({ text: '识别结果', audioSeconds: 1, inferenceSeconds: 0.2 })),
    },
    readAloud: options.readAloud,
    authorizeSession: options.authorizeSession ?? (async () => 'ws-1'),
  });
}

function readAloud(plan: HostReadingPlan, synthesize: HostReadAloud['synthesize']): HostReadAloud {
  return {
    async *follow() { yield { state: 'ready' as const, synthesis: { voices: ['stella'], voice: 'stella', sampleRate: 24_000 } }; },
    plan: async () => plan,
    synthesize,
  };
}

test('catalog projects readiness without exposing Host diagnostics', async () => {
  const subject = bridge({ readAloud: readAloud({ seq: 1, segments: [], dispatchBelowMs: 15_000, sampleRate: 24_000, voice: 'stella' }, async function* () {}) });
  const result = await subject.execute('speech.catalog', { ownerId: 'owner-1', workspaceId: 'ws-1' }, context()) as {
    asr: { state: string; providerId: string; maxPcmBytes: number };
    tts: { state: string; sampleRate: number };
  };
  assert.equal(result.asr.state, 'ready');
  assert.equal(result.asr.providerId, 'deepseek-asr');
  assert.equal(result.asr.maxPcmBytes, catalog.maxAudioBytes - 44);
  assert.equal(result.tts.state, 'ready');
  assert.equal(result.tts.sampleRate, 24_000);
});

test('ASR accepts ordered memory chunks, de-duplicates retries and submits one canonical WAV', async () => {
  let submitted: { audioBase64: string; language?: string } | undefined;
  let calls = 0;
  const subject = bridge({
    transcribe: async (request) => {
      calls += 1;
      submitted = request;
      return { text: '你好', audioSeconds: 0.00025, inferenceSeconds: 0.01 };
    },
  });
  const started = await subject.execute('speech.asr.start', { ownerId: 'owner-1', workspaceId: 'ws-1', language: 'auto' }, context()) as { uploadId: string; maxChunkBytes: number };
  assert.equal(started.maxChunkBytes, 16 * 1024);
  const audio = Buffer.from([1, 0, 2, 0, 3, 0, 4, 0]).toString('base64');
  const first = { ownerId: 'owner-1', workspaceId: 'ws-1', uploadId: started.uploadId, seq: 0, audioBase64: audio };
  assert.deepEqual(await subject.execute('speech.asr.chunk', first, context()), { accepted: true, nextSeq: 1, bufferedBytes: 8 });
  assert.deepEqual(await subject.execute('speech.asr.chunk', first, context()), { accepted: true, nextSeq: 1, bufferedBytes: 8 });
  await assert.rejects(subject.execute('speech.asr.chunk', { ...first, audioBase64: Buffer.from([9, 0]).toString('base64') }, context()), /different audio/);
  const result = await subject.execute('speech.asr.finish', { ownerId: 'owner-1', workspaceId: 'ws-1', uploadId: started.uploadId }, context()) as { text: string };
  assert.equal(result.text, '你好');
  assert.equal(calls, 1);
  assert.ok(submitted);
  const wav = Buffer.from(submitted.audioBase64, 'base64');
  assert.equal(wav.toString('ascii', 0, 4), 'RIFF');
  assert.equal(wav.toString('ascii', 8, 12), 'WAVE');
  assert.equal(wav.readUInt16LE(22), 1);
  assert.equal(wav.readUInt32LE(24), 16_000);
  assert.equal(wav.readUInt32LE(40), 8);
  assert.deepEqual([...wav.subarray(44)], [1, 0, 2, 0, 3, 0, 4, 0]);
  await assert.rejects(subject.execute('speech.asr.finish', { ownerId: 'owner-1', workspaceId: 'ws-1', uploadId: started.uploadId }, context()), /no longer active/);
});

test('ASR rejects out-of-order, malformed and unauthorized audio before billing', async () => {
  let calls = 0;
  const subject = bridge({ transcribe: async () => { calls += 1; return { text: '', audioSeconds: 0, inferenceSeconds: 0 }; } });
  const started = await subject.execute('speech.asr.start', { ownerId: 'owner-1', workspaceId: 'ws-1' }, context()) as { uploadId: string };
  await assert.rejects(subject.execute('speech.asr.chunk', {
    ownerId: 'owner-1', workspaceId: 'ws-1', uploadId: started.uploadId, seq: 1, audioBase64: 'AQA=',
  }, context()), /in sequence/);
  await assert.rejects(subject.execute('speech.asr.chunk', {
    ownerId: 'owner-1', workspaceId: 'ws-1', uploadId: started.uploadId, seq: 0, audioBase64: 'AQA=\n',
  }, context()), /audioBase64 is invalid/);
  await assert.rejects(subject.execute('speech.asr.chunk', {
    ownerId: 'owner-1', workspaceId: 'ws-1', uploadId: started.uploadId, seq: 0, audioBase64: 'AQ==',
  }, context()), /whole 16-bit samples/);
  await assert.rejects(subject.execute('speech.asr.start', { ownerId: 'owner-1', workspaceId: 'ws-other' }, context()), /not in the desktop grant/);
  assert.equal(calls, 0);
});

test('ASR finish is single-flight and cancellation aborts the submitted provider', async () => {
  let calls = 0;
  let providerSignal: AbortSignal | undefined;
  const subject = bridge({
    transcribe: async (_request, signal) => {
      calls += 1;
      providerSignal = signal;
      return await new Promise((_resolve, reject) => {
        if (signal.aborted) reject(signal.reason);
        else signal.addEventListener('abort', () => reject(signal.reason), { once: true });
      });
    },
  });
  const started = await subject.execute('speech.asr.start', { ownerId: 'owner-1', workspaceId: 'ws-1' }, context()) as { uploadId: string };
  await subject.execute('speech.asr.chunk', {
    ownerId: 'owner-1', workspaceId: 'ws-1', uploadId: started.uploadId, seq: 0, audioBase64: 'AQA=',
  }, context());
  const finishing = subject.execute('speech.asr.finish', { ownerId: 'owner-1', workspaceId: 'ws-1', uploadId: started.uploadId }, context());
  await assert.rejects(subject.execute('speech.asr.finish', { ownerId: 'owner-1', workspaceId: 'ws-1', uploadId: started.uploadId }, context()), /original requestId/);
  assert.equal(calls, 1);
  assert.deepEqual(await subject.execute('speech.asr.cancel', { ownerId: 'owner-1', workspaceId: 'ws-1', uploadId: started.uploadId }, context()), { cancelled: true, absent: false });
  assert.ok(providerSignal);
  assert.equal(providerSignal.aborted, true);
  await assert.rejects(finishing, /cancelled/);
  assert.deepEqual(await subject.execute('speech.asr.cancel', { ownerId: 'owner-1', workspaceId: 'ws-1', uploadId: started.uploadId }, context()), { cancelled: true, absent: true });
});

test('TTS plans once and lazily streams bounded frames across segments', async () => {
  const opened: number[] = [];
  const plan: HostReadingPlan = {
    seq: 42,
    segments: [{ start: 0, end: 2 }, { start: 2, end: 4 }],
    dispatchBelowMs: 15_000,
    sampleRate: 24_000,
    voice: 'stella',
  };
  const subject = bridge({
    readAloud: readAloud(plan, async function* (request) {
      opened.push(request.start);
      yield { pcm: Buffer.from([request.start, 0]).toString('base64') };
      yield { pcm: Buffer.from([request.start + 1, 0]).toString('base64') };
    }),
  });
  const started = await subject.execute('speech.tts.start', {
    ownerId: 'owner-1', workspaceId: 'ws-1', sessionId: 'session-1', messageId: 'message-1',
  }, context()) as { playbackId: string; segmentCount: number };
  assert.equal(started.segmentCount, 2);
  assert.deepEqual(opened, []);
  const first = await subject.execute('speech.tts.next', { ownerId: 'owner-1', workspaceId: 'ws-1', playbackId: started.playbackId, maxFrames: 2 }, context()) as { frames: string[]; done: boolean };
  assert.equal(first.frames.length, 2);
  assert.equal(first.done, false);
  assert.deepEqual(opened, [0]);
  const second = await subject.execute('speech.tts.next', { ownerId: 'owner-1', workspaceId: 'ws-1', playbackId: started.playbackId, maxFrames: 2 }, context()) as { frames: string[]; done: boolean };
  assert.equal(second.frames.length, 2);
  assert.equal(second.done, false);
  assert.deepEqual(opened, [0, 2]);
  const end = await subject.execute('speech.tts.next', { ownerId: 'owner-1', workspaceId: 'ws-1', playbackId: started.playbackId }, context()) as { frames: string[]; done: boolean };
  assert.deepEqual(end.frames, []);
  assert.equal(end.done, true);
  await assert.rejects(subject.execute('speech.tts.next', { ownerId: 'owner-1', workspaceId: 'ws-1', playbackId: started.playbackId }, context()), /no longer active/);
});

test('TTS stop aborts the current provider and late frames cannot be read', async () => {
  let providerSignal: AbortSignal | undefined;
  const subject = bridge({
    readAloud: readAloud({ seq: 1, segments: [{ start: 0, end: 2 }], dispatchBelowMs: 15_000, sampleRate: 24_000, voice: 'stella' }, async function* (_request, signal) {
      providerSignal = signal;
      yield { pcm: 'AQA=' };
      await new Promise<void>((_resolve, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }));
    }),
  });
  const started = await subject.execute('speech.tts.start', {
    ownerId: 'owner-1', workspaceId: 'ws-1', sessionId: 'session-1', messageId: 'message-1',
  }, context()) as { playbackId: string };
  await subject.execute('speech.tts.next', { ownerId: 'owner-1', workspaceId: 'ws-1', playbackId: started.playbackId, maxFrames: 1 }, context());
  assert.ok(providerSignal);
  assert.equal(providerSignal.aborted, false);
  assert.deepEqual(await subject.execute('speech.tts.stop', { ownerId: 'owner-1', workspaceId: 'ws-1', playbackId: started.playbackId }, context()), { stopped: true, absent: false });
  assert.equal(providerSignal.aborted, true);
  assert.deepEqual(await subject.execute('speech.tts.stop', { ownerId: 'owner-1', workspaceId: 'ws-1', playbackId: started.playbackId }, context()), { stopped: true, absent: true });
});

test('TTS verifies session ownership before planning and on every frame pull', async () => {
  let plans = 0;
  const authorized: string[] = [];
  const subject = bridge({
    authorizeSession: async (sessionId, workspaceId) => {
      authorized.push(`${sessionId}:${workspaceId}`);
      if (authorized.length > 1) throw new Error('grant revoked');
      return workspaceId;
    },
    readAloud: {
      async *follow() { yield { state: 'ready' as const }; },
      plan: async () => { plans += 1; return { seq: 1, segments: [{ start: 0, end: 1 }], dispatchBelowMs: 1, sampleRate: 24_000, voice: 'stella' }; },
      async *synthesize() { yield { pcm: 'AQA=' }; },
    },
  });
  const started = await subject.execute('speech.tts.start', {
    ownerId: 'owner-1', workspaceId: 'ws-1', sessionId: 'session-1', messageId: 'message-1',
  }, context()) as { playbackId: string };
  await assert.rejects(subject.execute('speech.tts.next', { ownerId: 'owner-1', workspaceId: 'ws-1', playbackId: started.playbackId }, context()), /grant revoked/);
  assert.equal(plans, 1);
  assert.deepEqual(authorized, ['session-1:ws-1', 'session-1:ws-1']);
});

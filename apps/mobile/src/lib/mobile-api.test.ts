import assert from 'node:assert/strict';
import test from 'node:test';

import {
  createMobileSession,
  describeMobileApiError,
  getMobileAccessOverview,
  getMobileGeneratedExperts,
  getMobileSessions,
  getMobileSessionModel,
  getMobileSessionSync,
  getSessionPreset,
  getMobileTranscript,
  getMobileMessageContent,
  getMobileMessageFeedback,
  getMobileOwnedDevices,
  putMobileMessageFeedback,
  deleteMobileMessageFeedback,
  getMobileWorkspaceModel,
  getMobileWorkspaces,
  loginMobileDevice,
  MobileApiError,
  promptMobileSession,
  selectMobileSessionModel,
  uploadMobileAttachment,
  startMobileSpeechAsr,
  uploadMobileSpeechAsrChunk,
  finishMobileSpeechAsr,
  startMobileSpeechPlayback,
  nextMobileSpeechPlayback,
  stopMobileSpeechPlayback,
} from './mobile-api';


// A stalled body must not outlive the request timer, and an external abort must
// not be reported as a retryable timeout.
test('request timeout still fires while the response body stalls', async (t) => {
  const originalFetch = globalThis.fetch;
  const originalSetTimeout = globalThis.setTimeout;
  t.after(() => {
    globalThis.fetch = originalFetch;
    globalThis.setTimeout = originalSetTimeout;
  });
  // Run the 15s request timer on a short real timer so the test stays fast.
  globalThis.setTimeout = ((callback: () => void, delay?: number) =>
    originalSetTimeout(callback, delay === 15_000 ? 30 : delay)) as typeof setTimeout;
  let aborted = false;
  globalThis.fetch = async (_input, init) => ({
    ok: true,
    status: 200,
    statusText: 'OK',
    // The body only settles when the request layer aborts its own signal.
    text: () => new Promise<string>((_resolve, reject) => {
      init?.signal?.addEventListener('abort', () => { aborted = true; reject(new Error('aborted')); }, { once: true });
    }),
  } as unknown as Response);

  await assert.rejects(
    getMobileAccessOverview('https://connect.example.com', 'mobile-token'),
    (error: unknown) => {
      assert.ok(error instanceof MobileApiError);
      assert.equal(error.code, 'timeout');
      assert.equal(error.retryable, true);
      return true;
    },
  );
  assert.equal(aborted, true);
});

test('an externally aborted request reports cancelled, not timeout', async (t) => {
  const originalFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = originalFetch; });
  const external = new AbortController();
  globalThis.fetch = async (_input, init) => ({
    ok: true,
    status: 200,
    statusText: 'OK',
    text: () => new Promise<string>((_resolve, reject) => {
      // Only the request layer's own signal settles the body.
      init?.signal?.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
    }),
  } as unknown as Response);

  const pending = stopMobileSpeechPlayback('https://connect.example.com', 'mobile-token', {
    deviceId: 'dev-1', workspaceId: 'ws-1', playbackId: 'pb-1',
  }, external.signal);
  await new Promise((resolve) => setTimeout(resolve, 10));
  external.abort();
  await assert.rejects(pending, (error: unknown) => {
    assert.ok(error instanceof MobileApiError);
    assert.equal(error.code, 'cancelled');
    assert.equal(error.retryable, false);
    return true;
  });
});

test('getMobileMessageContent requests UTF-8 slices and validates byte spans', async (t) => {
  const originalFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = originalFetch; });
  const urls: string[] = [];
  let nextPayload: unknown = {
    sessionId: 's1', seq: 42, offsetBytes: 0, nextOffsetBytes: 6, fullBytes: 12, done: false, text: '中文',
  };
  globalThis.fetch = async (input) => {
    urls.push(String(input));
    return new Response(JSON.stringify(nextPayload), { status: 200 });
  };
  const page = await getMobileMessageContent('https://connect.example.com', 'token', 's1', {
    deviceId: 'dev-1', workspaceId: 'ws-1', seq: 42, offsetBytes: 0, limitBytes: 32768,
  });
  assert.deepEqual(page, {
    sessionId: 's1', seq: 42, offsetBytes: 0, nextOffsetBytes: 6, fullBytes: 12, done: false, text: '中文',
  });
  assert.match(urls[0] ?? '', /\/message-content\?/);
  assert.match(urls[0] ?? '', /seq=42/);
  assert.match(urls[0] ?? '', /limitBytes=32768/);

  nextPayload = { ...page as Record<string, unknown>, nextOffsetBytes: -1 };
  await assert.rejects(getMobileMessageContent('https://connect.example.com', 'token', 's1', {
    deviceId: 'dev-1', workspaceId: 'ws-1', seq: 42,
  }), MobileApiError);
});

test('transcript and sync preserve turn lifecycle metadata and partialText preview fields', async (t) => {
  const originalFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = originalFetch; });
  globalThis.fetch = async (input) => {
    const isSync = String(input).includes('/sync');
    const base = {
      sessionId: 's1', deviceId: 'dev-1', workspaceId: 'ws-1', active: false, hasMore: false,
      messages: [{
        id: 'm1', seq: 2, role: 'assistant', text: '预览', turn: 1, step: 3,
        partialText: true, fullTextBytes: 40000, occurredAt: '2026-01-01T00:00:01Z',
      }],
      turns: [{ turn: 1, startSeq: 1, endSeq: 5, reason: 'max-tokens', durationMs: 4500 }],
    };
    return new Response(JSON.stringify(isSync
      ? { ...base, mode: 'snapshot', throughSeq: 5, projectionVersion: 3 }
      : base), { status: 200 });
  };
  const transcript = await getMobileTranscript('https://connect.example.com', 'token', 's1', { deviceId: 'dev-1', workspaceId: 'ws-1' });
  assert.equal(transcript.messages[0]?.partialText, true);
  assert.equal(transcript.messages[0]?.fullTextBytes, 40000);
  assert.equal(transcript.messages[0]?.step, 3);
  assert.equal(transcript.turns?.[0]?.reason, 'max-tokens');
  const sync = await getMobileSessionSync('https://connect.example.com', 'token', 's1', { deviceId: 'dev-1', workspaceId: 'ws-1' });
  assert.equal(sync.turns?.[0]?.endSeq, 5);
  assert.equal(sync.messages[0]?.step, 3);
});

test('native speech ASR API streams bounded base64 chunks and preserves paid request ids', async (t) => {
  const originalFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = originalFetch; });
  const requests: { url: string; body: Record<string, unknown>; authorization?: string }[] = [];
  globalThis.fetch = async (input, init) => {
    requests.push({
      url: String(input),
      body: JSON.parse(String(init?.body)) as Record<string, unknown>,
      authorization: new Headers(init?.headers).get('Authorization') ?? undefined,
    });
    const path = String(input);
    const payload = path.endsWith('/start')
      ? { uploadId: 'asr-1', maxChunkBytes: 16384, maxPcmBytes: 4194260, maxDurationSeconds: 120 }
      : path.endsWith('/chunk')
        ? { accepted: true, nextSeq: 1, bufferedBytes: 2 }
        : { uploadId: 'asr-1', text: '识别结果', audioSeconds: 1, inferenceSeconds: 0.2 };
    return new Response(JSON.stringify(payload), { status: 200 });
  };
  const scope = { deviceId: 'dev-1', workspaceId: 'ws-1' };
  await startMobileSpeechAsr('https://connect.example.com', 'token', scope, { requestId: 'start-1', language: 'auto' });
  await uploadMobileSpeechAsrChunk('https://connect.example.com', 'token', { ...scope, uploadId: 'asr-1', seq: 0 }, new Uint8Array([1, 0]));
  const result = await finishMobileSpeechAsr('https://connect.example.com', 'token', { ...scope, uploadId: 'asr-1', requestId: 'finish-1' });
  assert.equal(result.text, '识别结果');
  assert.equal(requests[1]?.body.audioBase64, 'AQA=');
  assert.equal(requests[2]?.body.requestId, 'finish-1');
  assert.equal(requests.every((request) => request.authorization === 'Bearer token'), true);
});

test('native speech playback uses persistent message identity and bounded two-frame pull requests', async (t) => {
  const originalFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = originalFetch; });
  const requests: { url: string; body: Record<string, unknown> }[] = [];
  globalThis.fetch = async (input, init) => {
    const url = String(input);
    const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
    requests.push({ url, body });
    const payload = url.endsWith('/start')
      ? { playbackId: 'tts-1', sampleRate: 24000, segmentCount: 1, dispatchBelowMs: 15000, voice: 'stella' }
      : url.endsWith('/next')
        ? { frames: ['AQA=', 'AgA='], done: true, segmentIndex: 1 }
        : { stopped: true, absent: false };
    return new Response(JSON.stringify(payload), { status: 200 });
  };
  const scope = { deviceId: 'dev-1', workspaceId: 'ws-1' };
  await startMobileSpeechPlayback('https://connect.example.com', 'token', { ...scope, sessionId: 'sess-1', messageId: 'assistant-1', requestId: 'start-tts' });
  const next = await nextMobileSpeechPlayback('https://connect.example.com', 'token', { ...scope, playbackId: 'tts-1', requestId: 'next-tts' });
  assert.deepEqual(next.frames, ['AQA=', 'AgA=']);
  assert.equal(requests[1]?.body.maxFrames, 2);
  assert.equal(requests[1]?.body.requestId, 'next-tts');
  await stopMobileSpeechPlayback('https://connect.example.com', 'token', { ...scope, playbackId: 'tts-1' });
  assert.equal(requests[2]?.url.endsWith('/speech/tts/stop'), true);
});

test('session list allows Server command timeout before aborting without extending access calls', async (t) => {
  const originalFetch = globalThis.fetch;
  const originalSetTimeout = globalThis.setTimeout;
  t.after(() => {
    globalThis.fetch = originalFetch;
    globalThis.setTimeout = originalSetTimeout;
  });
  const timeouts: number[] = [];
  globalThis.setTimeout = ((callback: () => void, delay?: number) => {
    timeouts.push(delay ?? 0);
    return originalSetTimeout(callback, delay);
  }) as typeof setTimeout;
  globalThis.fetch = async (input) => new Response(
    JSON.stringify(String(input).endsWith('/access') ? { desktops: [] } : { sessions: [], warnings: [] }),
    { status: 200, headers: { 'Content-Type': 'application/json' } },
  );

  await getMobileAccessOverview('https://connect.example.com', 'mobile-token');
  await getMobileSessions('https://connect.example.com', 'mobile-token');
  assert.deepEqual(timeouts, [15_000, 25_000]);
});

test('session list forwards paging parameters and surfaces nextCursor', async (t) => {
  const originalFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = originalFetch; });
  let requestedUrl = '';
  globalThis.fetch = async (input) => {
    requestedUrl = String(input);
    return new Response(JSON.stringify({
      sessions: [], warnings: [], nextCursor: 'cursor-abc', total: 120, running: 5,
    }), { status: 200, headers: { 'Content-Type': 'application/json' } });
  };

  const page = await getMobileSessions('https://connect.example.com', 'mobile-token', {
    deviceId: 'dev-1', limit: 50, cursor: 'cursor-prev', status: 'running', query: 'HongLing',
  });
  assert.equal(requestedUrl, 'https://connect.example.com/v1/mobile/sessions?deviceId=dev-1&limit=50&cursor=cursor-prev&status=running&query=HongLing');
  assert.equal(page.nextCursor, 'cursor-abc');
  assert.equal(page.total, 120);
  assert.equal(page.running, 5);
});

test('session list without limit keeps the unpaged contract', async (t) => {
  const originalFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = originalFetch; });
  let requestedUrl = '';
  globalThis.fetch = async (input) => {
    requestedUrl = String(input);
    return new Response(JSON.stringify({ sessions: [], warnings: [] }), { status: 200 });
  };

  const page = await getMobileSessions('https://connect.example.com', 'mobile-token');
  assert.equal(requestedUrl, 'https://connect.example.com/v1/mobile/sessions');
  assert.equal('nextCursor' in page, false);
});

test('session list forwards the selected device filter', async (t) => {
  const originalFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = originalFetch; });
  let requestedUrl = '';
  globalThis.fetch = async (input) => {
    requestedUrl = String(input);
    return new Response(JSON.stringify({ sessions: [], warnings: [] }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    });
  };

  await getMobileSessions('https://connect.example.com', 'mobile-token', { deviceId: 'dev-current' });
  assert.equal(requestedUrl, 'https://connect.example.com/v1/mobile/sessions?deviceId=dev-current');
});

test('mobile session create posts only the supported grant-scoped fields', async (t) => {
  const originalFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = originalFetch; });
  let requestedUrl = '';
  let authorization = '';
  let requestBody = '';
  globalThis.fetch = async (input, init) => {
    requestedUrl = String(input);
    authorization = new Headers(init?.headers).get('Authorization') ?? '';
    requestBody = String(init?.body ?? '');
    return new Response(JSON.stringify({ sessionId: 'sess-created', workspaceId: 'ws-1', agentPreset: 'default' }), {
      status: 201,
      headers: { 'Content-Type': 'application/json' },
    });
  };

  const created = await createMobileSession('https://connect.example.com/', 'mobile-token', {
    requestId: 'mcr-1', deviceId: 'dev-1', workspaceId: 'ws-1',
  });

  assert.equal(requestedUrl, 'https://connect.example.com/v1/mobile/sessions');
  assert.equal(authorization, 'Bearer mobile-token');
  assert.deepEqual(JSON.parse(requestBody), { requestId: 'mcr-1', deviceId: 'dev-1', workspaceId: 'ws-1' });
  assert.equal(requestBody.includes('mobile-token'), false);
  assert.deepEqual(created, { sessionId: 'sess-created', workspaceId: 'ws-1', agentPreset: 'default' });
});

test('mobile session create includes an explicit preset without changing request identity', async (t) => {
  const originalFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = originalFetch; });
  const bodies: unknown[] = [];
  globalThis.fetch = async (_input, init) => {
    bodies.push(JSON.parse(String(init?.body)));
    return new Response(JSON.stringify({ sessionId: 'sess-created', workspaceId: 'ws-1', agentPreset: 'ptc' }), {
      status: 201, headers: { 'Content-Type': 'application/json' },
    });
  };
  const request = { requestId: 'mcr-stable', deviceId: 'dev-1', workspaceId: 'ws-1', agentPreset: 'ptc' as const };
  await createMobileSession('https://connect.example.com', 'mobile-token', request);
  await createMobileSession('https://connect.example.com', 'mobile-token', request);
  assert.deepEqual(bodies, [request, request]);
});

test('mobile session create rejects an incomplete desktop result', async (t) => {
  const originalFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = originalFetch; });
  globalThis.fetch = async () => new Response(JSON.stringify({ sessionId: 'sess-created' }), {
    status: 201,
    headers: { 'Content-Type': 'application/json' },
  });

  await assert.rejects(
    createMobileSession('https://connect.example.com', 'mobile-token', {
      requestId: 'mcr-1', deviceId: 'dev-1', workspaceId: 'ws-1',
    }),
    (error: unknown) => error instanceof MobileApiError && error.code === 'invalid_response',
  );
});

test('session preset query validates identity and keeps unknown distinct from standard', async (t) => {
  const originalFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = originalFetch; });
  let requestedUrl = '';
  globalThis.fetch = async (input) => {
    requestedUrl = String(input);
    return new Response(JSON.stringify({ sessionId: 'sess-1', workspaceId: 'ws-1', status: 'unknown' }), {
      status: 200, headers: { 'Content-Type': 'application/json' },
    });
  };
  const unknown = await getSessionPreset('https://connect.example.com', 'mobile-token', 'sess-1', { deviceId: 'dev-1', workspaceId: 'ws-1' });
  assert.match(requestedUrl, /\/v1\/mobile\/sessions\/sess-1\/preset\?deviceId=dev-1&workspaceId=ws-1$/);
  assert.deepEqual(unknown, { sessionId: 'sess-1', workspaceId: 'ws-1', status: 'unknown' });

  globalThis.fetch = async () => new Response(JSON.stringify({ sessionId: 'sess-other', workspaceId: 'ws-1', status: 'ready', agentPreset: 'standard' }), {
    status: 200, headers: { 'Content-Type': 'application/json' },
  });
  await assert.rejects(
    getSessionPreset('https://connect.example.com', 'mobile-token', 'sess-1', { deviceId: 'dev-1', workspaceId: 'ws-1' }),
    /不匹配/,
  );
});

test('session preset query accepts the known ready presets including readable cordis', async (t) => {
  const originalFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = originalFetch; });
  for (const agentPreset of ['standard', 'cordis', 'ptc'] as const) {
    globalThis.fetch = async () => new Response(JSON.stringify({ sessionId: 'sess-1', workspaceId: 'ws-1', status: 'ready', agentPreset }), {
      status: 200, headers: { 'Content-Type': 'application/json' },
    });
    assert.equal((await getSessionPreset('https://connect.example.com', 'mobile-token', 'sess-1', { deviceId: 'dev-1', workspaceId: 'ws-1' })).agentPreset, agentPreset);
  }
  globalThis.fetch = async () => new Response(JSON.stringify({ sessionId: 'sess-1', workspaceId: 'ws-1', status: 'ready', agentPreset: 'custom' }), {
    status: 200, headers: { 'Content-Type': 'application/json' },
  });
  await assert.rejects(getSessionPreset('https://connect.example.com', 'mobile-token', 'sess-1', { deviceId: 'dev-1', workspaceId: 'ws-1' }));

  for (const invalid of [
    { sessionId: 'sess-1', workspaceId: 'ws-1', status: 'ready' },
    { sessionId: 'sess-1', workspaceId: 'ws-1', status: 'unknown', agentPreset: 'standard' },
  ]) {
    globalThis.fetch = async () => new Response(JSON.stringify(invalid), {
      status: 200, headers: { 'Content-Type': 'application/json' },
    });
    await assert.rejects(getSessionPreset('https://connect.example.com', 'mobile-token', 'sess-1', { deviceId: 'dev-1', workspaceId: 'ws-1' }));
  }
});

test('mobile transcript preserves delivered attachments and delivery-only messages', async (t) => {
  const originalFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = originalFetch; });
  globalThis.fetch = async () => new Response(JSON.stringify({
    sessionId: 'sess-1',
    deviceId: 'dev-1',
    workspaceId: 'ws-1',
    messages: [{
      id: 'delivery-12-0',
      seq: 12,
      role: 'assistant',
      text: '',
      delivery: true,
      occurredAt: '2026-11-03T01:00:00.000Z',
      attachments: [{
        attachmentId: 'att_b7Qk2m9xT4pL0rVc8sN1',
        kind: 'image',
        name: 'architecture.png',
        mime: 'image/png',
        bytes: 184320,
        width: 1280,
        height: 720,
        source: 'deliverable',
        description: '本轮的架构图',
        state: 'ready',
        sha256: '9f2c0123456789abcdef',
      }],
    }],
    hasMore: false,
    active: false,
  }), {
    status: 200,
    headers: { 'Content-Type': 'application/json' },
  });

  const transcript = await getMobileTranscript(
    'https://connect.example.com',
    'mobile-token',
    'sess-1',
    { deviceId: 'dev-1', workspaceId: 'ws-1' },
  );

  assert.equal(transcript.messages.length, 1);
  assert.equal(transcript.messages[0]?.delivery, true);
  assert.deepEqual(transcript.messages[0]?.attachments, [{
    attachmentId: 'att_b7Qk2m9xT4pL0rVc8sN1',
    kind: 'image',
    name: 'architecture.png',
    mime: 'image/png',
    bytes: 184320,
    width: 1280,
    height: 720,
    source: 'deliverable',
    description: '本轮的架构图',
    state: 'ready',
    sha256: '9f2c0123456789abcdef',
  }]);
});

test('mobile session sync preserves high-water and history cursors independently', async (t) => {
  const originalFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = originalFetch; });
  let requested = '';
  globalThis.fetch = async (input) => {
    requested = String(input);
    return new Response(JSON.stringify({
      sessionId: 'sess-1', deviceId: 'dev-1', workspaceId: 'ws-1',
      mode: 'delta', messages: [], throughSeq: 42, hasMore: false,
      projectionVersion: 1, active: false, historyCursor: 'before-30', historyHasMore: true,
    }), { status: 200, headers: { 'Content-Type': 'application/json' } });
  };
  const result = await getMobileSessionSync('https://connect.example.com', 'mobile-token', 'sess-1', {
    deviceId: 'dev-1', workspaceId: 'ws-1', afterSeq: 41, limit: 100,
  });
  const url = new URL(requested);
  assert.equal(url.pathname, '/v1/mobile/sessions/sess-1/sync');
  assert.equal(url.searchParams.get('afterSeq'), '41');
  assert.equal(url.searchParams.get('limit'), '100');
  assert.equal(result.throughSeq, 42);
  assert.equal(result.historyCursor, 'before-30');
  assert.equal(result.historyHasMore, true);
});

test('mobile session sync rejects invalid cursor and pagination metadata', async (t) => {
  const originalFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = originalFetch; });
  for (const invalid of [
    { throughSeq: -1 },
    { projectionVersion: 0 },
    { hasMore: 'false' },
    { historyCursor: '' },
  ]) {
    globalThis.fetch = async () => new Response(JSON.stringify({
      sessionId: 'sess-1', deviceId: 'dev-1', workspaceId: 'ws-1',
      mode: 'delta', messages: [], throughSeq: 42, hasMore: false,
      projectionVersion: 1, active: false, ...invalid,
    }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    await assert.rejects(getMobileSessionSync('https://connect.example.com', 'mobile-token', 'sess-1', {
      deviceId: 'dev-1', workspaceId: 'ws-1',
    }));
  }
});

test('mobile transcript keeps folded tool steps and their turn metadata', async (t) => {
  const originalFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = originalFetch; });
  globalThis.fetch = async () => new Response(JSON.stringify({
    sessionId: 'sess-1',
    deviceId: 'dev-1',
    workspaceId: 'ws-1',
    messages: [{
      id: 'tool-call-1',
      seq: 9,
      role: 'tool',
      text: '',
      toolName: 'bash',
      toolCallId: 'call-1',
      summary: 'pnpm test --workspace server',
      status: 'ok',
      durationMs: 1500,
      turn: 3,
      occurredAt: '2026-11-03T01:00:00.000Z',
    }],
    hasMore: false,
    active: false,
  }), {
    status: 200,
    headers: { 'Content-Type': 'application/json' },
  });

  const transcript = await getMobileTranscript(
    'https://connect.example.com',
    'mobile-token',
    'sess-1',
    { deviceId: 'dev-1', workspaceId: 'ws-1' },
  );

  assert.deepEqual(
    {
      role: transcript.messages[0]?.role,
      summary: transcript.messages[0]?.summary,
      status: transcript.messages[0]?.status,
      durationMs: transcript.messages[0]?.durationMs,
      turn: transcript.messages[0]?.turn,
    },
    { role: 'tool', summary: 'pnpm test --workspace server', status: 'ok', durationMs: 1_500, turn: 3 },
  );
});

test('mobile transcript preserves the persistent Host message marker and fallback identity', async (t) => {
  const originalFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = originalFetch; });
  globalThis.fetch = async () => new Response(JSON.stringify({
    sessionId: 'sess-1', deviceId: 'dev-1', workspaceId: 'ws-1', hasMore: false, active: false,
    messages: [
      { id: 'host-msg-1', idPersistent: true, seq: 1, role: 'assistant', text: '真实', occurredAt: '2026-12-01T01:00:00.000Z' },
      { id: 'message-2', seq: 2, role: 'assistant', text: '回退', occurredAt: '2026-12-01T01:00:01.000Z' },
    ],
  }), { status: 200, headers: { 'Content-Type': 'application/json' } });
  const transcript = await getMobileTranscript('https://connect.example.com', 'mobile-token', 'sess-1', { deviceId: 'dev-1', workspaceId: 'ws-1' });
  assert.equal(transcript.messages[0]?.idPersistent, true);
  assert.equal(transcript.messages[1]?.id, 'message-2');
  assert.equal(transcript.messages[1]?.idPersistent, undefined);
});

test('mobile transcript preserves valid expert display metadata and ignores malformed optional fields', async (t) => {
  const originalFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = originalFetch; });
  const command = '/dshc-expert-quality-mentor-aaaaaaaaaaaa';
  globalThis.fetch = async () => new Response(JSON.stringify({
    sessionId: 'sess-1', deviceId: 'dev-1', workspaceId: 'ws-1', hasMore: false, active: false,
    messages: [
      { id: 'm1', seq: 1, role: 'user', text: `${command} 原文`, occurredAt: '2026-12-01T01:00:00.000Z',
        expert: { command, displayName: '质量导师', status: 'ready' } },
      { id: 'm2', seq: 2, role: 'user', text: '旧服务端原文', occurredAt: '2026-12-01T01:00:01.000Z', expert: { invalid: true } },
    ],
  }), { status: 200, headers: { 'Content-Type': 'application/json' } });
  const transcript = await getMobileTranscript('https://connect.example.com', 'mobile-token', 'sess-1', { deviceId: 'dev-1', workspaceId: 'ws-1' });
  assert.deepEqual(transcript.messages[0]?.expert, { command, displayName: '质量导师', status: 'ready' });
  assert.equal(transcript.messages[0]?.text, `${command} 原文`);
  assert.equal(transcript.messages[1]?.expert, undefined);
  assert.equal(transcript.messages[1]?.text, '旧服务端原文');
});

test('mobile model catalog uses the granted query and parses nested reasoning metadata', async (t) => {
  const originalFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = originalFetch; });
  let requestedUrl = '';
  let authorization = '';
  globalThis.fetch = async (input, init) => {
    requestedUrl = String(input);
    authorization = new Headers(init?.headers).get('Authorization') ?? '';
    return new Response(JSON.stringify({
      sessionId: 'sess-1', deviceId: 'dev-1', workspaceId: 'ws-1',
      default: { provider: 'deepseek', model: 'deepseek-chat' },
      lastUsed: null,
      next: { provider: 'deepseek', model: 'deepseek-reasoner', reasoningEffort: 'high' },
      effective: { provider: 'deepseek', model: 'deepseek-reasoner', reasoningEffort: 'high' },
      routableProviders: ['deepseek'],
      groups: [{
        id: 'deepseek', name: 'DeepSeek',
        models: [{
          id: 'deepseek-reasoner', name: 'DeepSeek Reasoner',
          reasoning: { efforts: [{ id: 'high', name: 'High' }], defaultEffort: 'high' },
          badge: { text: { en: 'Reasoning', 'zh-CN': '推理' }, tone: 'blue' },
        }],
      }],
      failures: [], projectionKind: 'sequenced',
    }), { status: 200, headers: { 'Content-Type': 'application/json' } });
  };

  const catalog = await getMobileSessionModel('https://connect.example.com/', 'mobile-token', 'sess-1', {
    deviceId: 'dev-1', workspaceId: 'ws-1',
  });
  const url = new URL(requestedUrl);
  assert.equal(url.pathname, '/v1/mobile/sessions/sess-1/model');
  assert.equal(url.searchParams.get('deviceId'), 'dev-1');
  assert.equal(url.searchParams.get('workspaceId'), 'ws-1');
  assert.equal(authorization, 'Bearer mobile-token');
  assert.equal(catalog.effective.reasoningEffort, 'high');
  assert.equal(catalog.groups[0]?.models[0]?.reasoning?.defaultEffort, 'high');
  assert.deepEqual(catalog.groups[0]?.models[0]?.badge, {
    text: { en: 'Reasoning', 'zh-CN': '推理' }, tone: 'blue',
  });
});

test('mobile workspace model catalog has no session identity and keeps the desktop default', async (t) => {
  const originalFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = originalFetch; });
  let requestedUrl = '';
  globalThis.fetch = async (input) => {
    requestedUrl = String(input);
    return new Response(JSON.stringify({
      deviceId: 'dev-1', workspaceId: 'ws-1',
      default: { provider: 'deepseek', model: 'deepseek-chat' },
      lastUsed: null, next: null,
      effective: { provider: 'deepseek', model: 'deepseek-chat' },
      routableProviders: ['deepseek'], groups: [], failures: [], projectionKind: 'new-session',
    }), { status: 200, headers: { 'Content-Type': 'application/json' } });
  };

  const catalog = await getMobileWorkspaceModel('https://connect.example.com/', 'mobile-token', {
    deviceId: 'dev-1', workspaceId: 'ws-1',
  });
  const url = new URL(requestedUrl);
  assert.equal(url.pathname, '/v1/mobile/workspaces/ws-1/model');
  assert.equal(url.searchParams.get('deviceId'), 'dev-1');
  assert.equal(url.searchParams.has('workspaceId'), false);
  assert.equal(catalog.sessionId, '');
  assert.equal(catalog.projectionKind, 'new-session');
  assert.deepEqual(catalog.effective, catalog.default);
  assert.equal(catalog.next, null);
});

test('mobile model selection posts the complete stable request without exposing the token', async (t) => {
  const originalFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = originalFetch; });
  let requestedUrl = '';
  let requestBody = '';
  globalThis.fetch = async (input, init) => {
    requestedUrl = String(input);
    requestBody = String(init?.body ?? '');
    return new Response(JSON.stringify({
      sessionId: 'sess-1', requestId: 'model-1',
      selected: { provider: 'deepseek', model: 'deepseek-reasoner', reasoningEffort: 'high' },
    }), { status: 200, headers: { 'Content-Type': 'application/json' } });
  };

  const result = await selectMobileSessionModel('https://connect.example.com', 'mobile-token', 'sess-1', {
    requestId: 'model-1', deviceId: 'dev-1', workspaceId: 'ws-1',
    provider: 'deepseek', model: 'deepseek-reasoner', reasoningEffort: 'high',
  });
  assert.equal(requestedUrl, 'https://connect.example.com/v1/mobile/sessions/sess-1/model');
  assert.deepEqual(JSON.parse(requestBody), {
    requestId: 'model-1', deviceId: 'dev-1', workspaceId: 'ws-1',
    provider: 'deepseek', model: 'deepseek-reasoner', reasoningEffort: 'high',
  });
  assert.equal(requestBody.includes('mobile-token'), false);
  assert.equal(result.selected.reasoningEffort, 'high');
});

test('mobile attachment upload sends the picked bytes and returns the staging id', async (t) => {
  const originalFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = originalFetch; });
  let requestedUrl = '';
  let requestHeaders = new Headers();
  let requestBytes: number[] = [];
  globalThis.fetch = async (input, init) => {
    requestedUrl = String(input);
    requestHeaders = new Headers(init?.headers);
    requestBytes = Array.from(init?.body as unknown as Uint8Array);
    return new Response(JSON.stringify({
      attachmentId: 'atu_camera', kind: 'image', name: '拍照 1.jpg', mime: 'image/jpeg', bytes: 4,
    }), { status: 201, headers: { 'Content-Type': 'application/json' } });
  };

  const staged = await uploadMobileAttachment('https://connect.example.com/', 'mobile-token', 'sess-1', {
    deviceId: 'dev-1', workspaceId: 'ws-1', name: '拍照 1.jpg', mime: 'image/jpeg',
    bytes: new Uint8Array([0, 1, 2, 255]),
  });

  const url = new URL(requestedUrl);
  assert.equal(url.pathname, '/v1/mobile/sessions/sess-1/attachments');
  assert.equal(url.searchParams.get('deviceId'), 'dev-1');
  assert.equal(url.searchParams.get('workspaceId'), 'ws-1');
  assert.equal(requestHeaders.get('Authorization'), 'Bearer mobile-token');
  assert.equal(requestHeaders.get('X-DSH-Attachment-Name-Encoding'), 'url');
  assert.equal(decodeURIComponent(requestHeaders.get('X-DSH-Attachment-Name') ?? ''), '拍照 1.jpg');
  assert.deepEqual(requestBytes, [0, 1, 2, 255]);
  assert.equal(staged.attachmentId, 'atu_camera');
});

test('disabled attachment uploads give an actionable error distinct from other missing resources', () => {
  assert.match(describeMobileApiError(new MobileApiError('not_found', 'attachment upload is disabled', 404)), /readwrite/);
  assert.doesNotMatch(describeMobileApiError(new MobileApiError('not_found', 'session not found', 404)), /readwrite/);
});

test('mobile prompt includes every freshly staged attachment id in composer order', async (t) => {
  const originalFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = originalFetch; });
  let requestBody = '';
  globalThis.fetch = async (_input, init) => {
    requestBody = String(init?.body ?? '');
    return new Response(JSON.stringify({ accepted: true }), {
      status: 200, headers: { 'Content-Type': 'application/json' },
    });
  };

  await promptMobileSession('https://connect.example.com', 'mobile-token', 'sess-1', {
    requestId: 'mpr-1', deviceId: 'dev-1', workspaceId: 'ws-1', text: '查看这些附件',
    attachmentIds: ['atu_camera', 'atu_document'],
  });

  assert.deepEqual(JSON.parse(requestBody), {
    requestId: 'mpr-1', deviceId: 'dev-1', workspaceId: 'ws-1', mode: 'queue', text: '查看这些附件',
    attachments: [{ attachmentId: 'atu_camera' }, { attachmentId: 'atu_document' }],
  });
  assert.equal(requestBody.includes('mobile-token'), false);
});

test('mobile login posts credentials without a bearer token or pairing code', async (t) => {
  const originalFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = originalFetch; });
  let requestedUrl = '';
  let method = '';
  let authorization: string | null = null;
  let requestBody = '';
  globalThis.fetch = async (input, init) => {
    requestedUrl = String(input);
    method = init?.method ?? '';
    authorization = new Headers(init?.headers).get('Authorization');
    requestBody = String(init?.body ?? '');
    return new Response(JSON.stringify({
      mobileDeviceId: 'mob-1',
      user: { id: 'usr-1', email: 'owner@example.com', displayName: 'Owner', role: 'owner' },
      accessToken: 'access-1',
      accessTokenExpiresAt: '2026-11-20T13:00:00.000Z',
      refreshToken: 'refresh-1',
      refreshTokenExpiresAt: '2026-12-20T13:00:00.000Z',
    }), { status: 200, headers: { 'Content-Type': 'application/json' } });
  };

  const session = await loginMobileDevice({
    serverUrl: 'https://connect.example.com/',
    email: ' Owner@Example.COM ',
    password: ' pass word ',
    deviceName: 'iPhone',
    platform: 'ios',
    appVersion: '0.1.0',
  });

  const body = JSON.parse(requestBody) as Record<string, unknown>;
  assert.equal(requestedUrl, 'https://connect.example.com/v1/mobile/auth/login');
  assert.equal(method, 'POST');
  assert.equal(authorization, null);
  assert.deepEqual(body, {
    email: 'Owner@Example.COM',
    password: ' pass word ',
    deviceName: 'iPhone',
    platform: 'ios',
    appVersion: '0.1.0',
  });
  assert.equal('code' in body, false);
  assert.equal(session.mobileDeviceId, 'mob-1');
  assert.equal(session.refreshToken, 'refresh-1');
});

test('user access policies become a read-only active permission view', async (t) => {
  const originalFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = originalFetch; });
  globalThis.fetch = async () => new Response(JSON.stringify({
    desktops: [{
      deviceId: 'dev-1',
      deviceName: 'Workstation',
      connectorVersion: '1.0.0',
      online: true,
      availableWorkspaces: [
        { id: 'ws-read', name: 'Read only', scopes: ['read'] },
        { id: 'ws-write', name: 'Writable', scopes: ['read', 'prompt'] },
      ],
      availableScopes: ['read', 'prompt'],
    }],
  }), { status: 200, headers: { 'Content-Type': 'application/json' } });

  const overview = await getMobileAccessOverview('https://connect.example.com', 'mobile-token');

  assert.deepEqual(overview.desktops[0]?.grant, {
    deviceId: 'dev-1',
    workspaces: [
      { id: 'ws-read', name: 'Read only', scopes: ['read'] },
      { id: 'ws-write', name: 'Writable', scopes: ['read', 'prompt'] },
    ],
    scopes: ['read', 'prompt'],
    status: 'active',
  });
});

test('owned desktop inventory uses Mobile Bearer and preserves visibility counts', async (t) => {
  const originalFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = originalFetch; });
  let requestedUrl = '';
  let authorization = '';
  globalThis.fetch = async (input, init) => {
    requestedUrl = String(input);
    authorization = new Headers(init?.headers).get('Authorization') ?? '';
    return new Response(JSON.stringify({
      devices: [{
        deviceId: 'dev-owned',
        deviceName: 'My workstation',
        connectorVersion: '1.2.0',
        status: 'active',
        online: true,
        lastSeenAt: '2026-12-19T12:00:00.000Z',
        visibleWorkspaceCount: 0,
        totalWorkspaceCount: 4,
      }],
    }), { status: 200, headers: { 'Content-Type': 'application/json' } });
  };

  const result = await getMobileOwnedDevices('https://connect.example.com/', 'mobile-token');
  assert.equal(requestedUrl, 'https://connect.example.com/v1/mobile/devices');
  assert.equal(authorization, 'Bearer mobile-token');
  assert.deepEqual(result.devices[0], {
    deviceId: 'dev-owned',
    deviceName: 'My workstation',
    connectorVersion: '1.2.0',
    status: 'active',
    online: true,
    lastSeenAt: '2026-12-19T12:00:00.000Z',
    visibleWorkspaceCount: 0,
    totalWorkspaceCount: 4,
  });
});

test('workspace responses do not require a device grant id', async (t) => {
  const originalFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = originalFetch; });
  globalThis.fetch = async () => new Response(JSON.stringify({
    workspaces: [{
      deviceId: 'dev-1',
      deviceName: 'Workstation',
      workspace: { id: 'ws-1', name: 'Project' },
      scopes: ['read'],
      online: true,
    }],
  }), { status: 200, headers: { 'Content-Type': 'application/json' } });

  const result = await getMobileWorkspaces('https://connect.example.com', 'mobile-token');

  assert.deepEqual(result.workspaces, [{
    deviceId: 'dev-1',
    deviceName: 'Workstation',
    workspace: { id: 'ws-1', name: 'Project' },
    scopes: ['read'],
    online: true,
  }]);
});

test('rate limited login has a specific retry message', () => {
  assert.equal(
    describeMobileApiError(new MobileApiError('rate_limited', 'too many attempts', 429, true)),
    '登录尝试过多，请稍后重试。',
  );
});

test('message feedback REST calls preserve scope, stable ids, versions and direct item responses', async (t) => {
  const originalFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = originalFetch; });
  const calls: { url: string; method: string; body: unknown }[] = [];
  const item = {
    messageId: 'msg/final', rating: 'negative', category: 'task-result', version: 'v2', createdAt: 1, updatedAt: 2,
  };
  globalThis.fetch = async (input, init) => {
    calls.push({ url: String(input), method: init?.method ?? 'GET', body: init?.body ? JSON.parse(String(init.body)) : null });
    const payload = calls.length === 1 ? { items: [] } : calls.length === 2 ? item : { absent: true };
    return new Response(JSON.stringify(payload), { status: 200, headers: { 'Content-Type': 'application/json' } });
  };
  const scope = { deviceId: 'dev-1', workspaceId: 'ws-1' };
  assert.deepEqual(await getMobileMessageFeedback('https://connect.example.com', 'token', 'sess/1', scope), []);
  assert.deepEqual(await putMobileMessageFeedback('https://connect.example.com', 'token', 'sess/1', 'msg/final', {
    ...scope, requestId: 'mfb-stable', rating: 'negative', category: 'task-result', note: '  ', ifVersion: null,
  }), item);
  await deleteMobileMessageFeedback('https://connect.example.com', 'token', 'sess/1', 'msg/final', {
    ...scope, requestId: 'mfb-stable', ifVersion: 'v2',
  });
  assert.deepEqual(calls.map((call) => ({ method: call.method, body: call.body })), [
    { method: 'GET', body: null },
    { method: 'PUT', body: { requestId: 'mfb-stable', rating: 'negative', category: 'task-result', ifVersion: null } },
    { method: 'DELETE', body: { requestId: 'mfb-stable', ifVersion: 'v2' } },
  ]);
  for (const call of calls) {
    const url = new URL(call.url);
    assert.equal(url.pathname, '/v1/mobile/sessions/sess%2F1/' + (call.method === 'GET' ? 'feedback' : 'messages/msg%2Ffinal/feedback'));
    assert.equal(url.searchParams.get('deviceId'), 'dev-1');
    assert.equal(url.searchParams.get('workspaceId'), 'ws-1');
  }
});

test('generated expert directory is device/workspace scoped and validates the response', async (t) => {
  const originalFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = originalFetch; });
  const revision = 'a'.repeat(64);
  const expert = {
    name: 'code-reviewer', displayName: '代码审查', description: '审查变更',
    profession: '工程师', revision, command: `/dshc-expert-code-reviewer-${revision.slice(0, 12)}`,
  };
  let requestedUrl = '';
  let authorization = '';
  globalThis.fetch = async (input, init) => {
    requestedUrl = String(input);
    authorization = new Headers(init?.headers).get('Authorization') ?? '';
    return new Response(JSON.stringify({ experts: [expert], unavailableCount: 1 }), {
      status: 200, headers: { 'Content-Type': 'application/json' },
    });
  };
  const list = await getMobileGeneratedExperts('https://connect.example.com', 'mobile-token', {
    deviceId: 'dev/1', workspaceId: 'ws 1',
  });
  const url = new URL(requestedUrl);
  assert.equal(url.pathname, '/v1/mobile/devices/dev%2F1/generated-experts');
  assert.equal(url.searchParams.get('workspaceId'), 'ws 1');
  assert.equal(authorization, 'Bearer mobile-token');
  assert.deepEqual(list, { experts: [expert], unavailableCount: 1 });

  globalThis.fetch = async () => new Response(JSON.stringify({
    experts: [{ ...expert, command: '/dshc-expert-other-aaaaaaaaaaaa' }], unavailableCount: 0,
  }), { status: 200, headers: { 'Content-Type': 'application/json' } });
  await assert.rejects(getMobileGeneratedExperts('https://connect.example.com', 'mobile-token', {
    deviceId: 'dev-1', workspaceId: 'ws-1',
  }), (error: unknown) => error instanceof MobileApiError && error.code === 'invalid_response');
});

test('mobile expert prompt sends only the exact selection, never the invocation command', async (t) => {
  const originalFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = originalFetch; });
  let requestBody = '';
  const revision = 'a'.repeat(64);
  globalThis.fetch = async (_input, init) => {
    requestBody = String(init?.body ?? '');
    return new Response(JSON.stringify({ accepted: true }), {
      status: 200, headers: { 'Content-Type': 'application/json' },
    });
  };
  await promptMobileSession('https://connect.example.com', 'mobile-token', 'sess-1', {
    requestId: 'mpr-expert', deviceId: 'dev-1', workspaceId: 'ws-1', text: '请审查',
    expert: { name: 'code-reviewer', revision },
  });
  assert.deepEqual(JSON.parse(requestBody), {
    requestId: 'mpr-expert', deviceId: 'dev-1', workspaceId: 'ws-1',
    mode: 'queue', text: '请审查', expert: { name: 'code-reviewer', revision },
  });
  assert.equal(requestBody.includes('/dshc-expert-'), false);
});

test('mobile transcript surfaces only valid ephemeral expert rejection metadata', async (t) => {
  const originalFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = originalFetch; });
  const response = (expertRejected: unknown) => ({
    sessionId: 'sess-1', deviceId: 'dev-1', workspaceId: 'ws-1',
    messages: [], hasMore: false, active: false, expertRejected,
  });
  globalThis.fetch = async () => new Response(JSON.stringify(response({ reason: 'unavailable', at: 12 })), {
    status: 200, headers: { 'Content-Type': 'application/json' },
  });
  const valid = await getMobileTranscript('https://connect.example.com', 'mobile-token', 'sess-1', {
    deviceId: 'dev-1', workspaceId: 'ws-1',
  });
  assert.deepEqual(valid.expertRejected, { reason: 'unavailable', at: 12 });

  globalThis.fetch = async () => new Response(JSON.stringify(response({ reason: 'invented', at: -1 })), {
    status: 200, headers: { 'Content-Type': 'application/json' },
  });
  const invalid = await getMobileTranscript('https://connect.example.com', 'mobile-token', 'sess-1', {
    deviceId: 'dev-1', workspaceId: 'ws-1',
  });
  assert.equal(invalid.expertRejected, undefined);
});

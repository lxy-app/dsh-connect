import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { runInNewContext } from 'node:vm';

import ts from 'typescript';

import { PcmSampleAligner } from '@shared/lib/pcm-stream';

type NativeListener = (event: { epoch: number; message?: string }) => void;
type StreamHandlers = { onAudio(pcm: Uint8Array): void; onFinish(): void; onError(cause: Error): void };

function createHarness(cached: Uint8Array | null = null) {
  const listeners = new Map<string, Set<NativeListener>>();
  const writes: number[] = [];
  const written = new Map<number, number[]>();
  let writeSeq = 0;
  const commands: string[] = [];
  let streamHandlers: StreamHandlers | null = null;
  const native = {
    isAvailable: true,
    start: async (_rate: number) => 1,
    write: async (buffer: ArrayBuffer) => {
      const bytes = [...new Uint8Array(buffer)];
      const id = ++writeSeq;
      writes.push(bytes.length);
      written.set(id, bytes);
    },
    pause: async () => { commands.push('pause'); },
    resume: async () => { commands.push('resume'); },
    finish: async () => { commands.push('finish'); },
    stop: async () => { commands.push('stop'); },
    addListener(event: string, listener: NativeListener) {
      const entries = listeners.get(event) ?? new Set<NativeListener>();
      entries.add(listener);
      listeners.set(event, entries);
      return { remove: () => entries.delete(listener) };
    },
  };
  const source = readFileSync(join(dirname(fileURLToPath(import.meta.url)), 'harmony-stream-player.ts'), 'utf8');
  const compiled = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText;
  const exports: Record<string, unknown> = {};
  const modules: Record<string, unknown> = {
    '../../modules/harmony-pcm-output': { HarmonyPcmOutputNative: native },
    '@shared/lib/pcm-stream': { PcmSampleAligner },
    '@/lib/volc-tts-cache': {
      publishVolcPcm: async () => undefined,
      readCachedVolcPcm: async () => cached,
    },
    '@/lib/volc-tts-stream': {
      openVolcTtsStream: (_options: unknown, handlers: StreamHandlers) => {
        streamHandlers = handlers;
        return { abort() { commands.push('abort'); } };
      },
    },
  };
  runInNewContext(compiled, {
    exports,
    require: (id: string) => {
      if (!(id in modules)) throw new Error('Unexpected import: ' + id);
      return modules[id];
    },
    __DEV__: false,
    console,
    Uint8Array,
    ArrayBuffer,
    Promise,
    Date,
    Error,
    Map,
    Set,
  });
  const PlayerClass = exports.HarmonyStreamPlayer as new (
    options: Record<string, unknown>,
    rate: number,
    applyPlaybackMode: () => Promise<void>,
    handlers: { onPlaying(): void; onPaused(): void; onFinished(): void; onError(cause: Error): void },
  ) => { start(): Promise<void>; pause(): Promise<void>; resume(): Promise<void>; stop(): Promise<void> };
  return {
    PlayerClass,
    writes,
    written,
    commands,
    getStreamHandlersOrNull: () => streamHandlers,
    getStreamHandlers: () => {
      assert.ok(streamHandlers, 'stream session should be opened');
      return streamHandlers;
    },
    emitStarted: () => { for (const listener of listeners.get('onStarted') ?? []) listener({ epoch: 1 }); },
    emitFinished: () => { for (const listener of listeners.get('onFinished') ?? []) listener({ epoch: 1 }); },
  };
}

const tick = () => new Promise<void>((resolve) => { setImmediate(resolve); });

async function waitFor(condition: () => boolean): Promise<void> {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    if (condition()) return;
    await tick();
  }
  assert.fail('Timed out waiting for HarmonyStreamPlayer state.');
}

test('Harmony stream player writes small network PCM chunks immediately instead of coalescing 1s blocks', async () => {
  const harness = createHarness();
  const errors: Error[] = [];
  const player = new harness.PlayerClass({
    apiKey: 'test', text: '你好世界', speaker: 'stella', endpoint: 'wss://example.com',
  }, 1, async () => undefined, {
    onPlaying: () => undefined,
    onPaused: () => undefined,
    onFinished: () => undefined,
    onError: (cause) => { errors.push(cause); },
  });

  const starting = player.start();
  await waitFor(() => harness.getStreamHandlersOrNull() !== null);
  harness.emitStarted();
  await starting;

  const part1 = new Uint8Array(3_001).map((_, index) => index % 250);
  const part2 = new Uint8Array(4_801).map((_, index) => (index + 7) % 250);
  const part3 = new Uint8Array(10_000).map((_, index) => (index + 13) % 250);
  const handlers = harness.getStreamHandlers();
  handlers.onAudio(part1);
  handlers.onAudio(part2);
  handlers.onAudio(part3);
  handlers.onFinish();
  await waitFor(() => harness.commands.includes('finish'));

  // 3,001 + 4,801 + 10,000 = 17,802 bytes, all even-aligned and written without waiting for 48 KB.
  assert.deepEqual(harness.writes, [3_000, 4_802, 10_000]);
  const emitted = Buffer.concat([...harness.written.values()].map((bytes) => Buffer.from(bytes)));
  assert.ok(emitted.equals(Buffer.concat([Buffer.from(part1), Buffer.from(part2), Buffer.from(part3)])));
  assert.deepEqual(errors, []);
  await player.stop();
});

test('Harmony stream player rejects a stream ending on a half sample and cleans up', async () => {
  const harness = createHarness();
  const errors: Error[] = [];
  const player = new harness.PlayerClass({
    apiKey: 'test', text: '测试', speaker: 'stella', endpoint: 'wss://example.com',
  }, 1, async () => undefined, {
    onPlaying: () => undefined,
    onPaused: () => undefined,
    onFinished: () => undefined,
    onError: (cause) => { errors.push(cause); },
  });
  const starting = player.start();
  await waitFor(() => harness.getStreamHandlersOrNull() !== null);
  harness.emitStarted();
  await starting;

  const handlers = harness.getStreamHandlers();
  handlers.onAudio(new Uint8Array(5_001));
  handlers.onFinish();
  await waitFor(() => errors.length === 1);
  assert.match(errors[0]!.message, /半个采样/);
  await player.stop();
});

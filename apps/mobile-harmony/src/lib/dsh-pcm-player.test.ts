import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { runInNewContext } from 'node:vm';

import ts from 'typescript';

type NativeListener = (event: { epoch: number }) => void;

function createHarness() {
  const listeners = new Map<string, Set<NativeListener>>();
  const writeReleases: (() => void)[] = [];
  const commands: string[] = [];
  const native = {
    isAvailable: true,
    start: async () => 1,
    pause: async () => { commands.push('pause'); },
    resume: async () => { commands.push('resume'); },
    stop: async () => { commands.push('stop'); },
    finish: async () => undefined,
    addListener(event: string, listener: NativeListener) {
      const entries = listeners.get(event) ?? new Set<NativeListener>();
      entries.add(listener);
      listeners.set(event, entries);
      return { remove: () => entries.delete(listener) };
    },
    write: (_buffer: ArrayBuffer) => new Promise<void>((resolve) => { writeReleases.push(resolve); }),
  };
  const source = readFileSync(join(dirname(fileURLToPath(import.meta.url)), 'dsh-pcm-player.ts'), 'utf8');
  const compiled = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText;
  const exports: Record<string, unknown> = {};
  const modules: Record<string, unknown> = {
    '../../modules/harmony-pcm-output': { HarmonyPcmOutputNative: native },
    'base64-js': { toByteArray: (value: string) => new Uint8Array(Buffer.from(value, 'base64')) },
  };
  runInNewContext(compiled, {
    exports,
    require: (id: string) => {
      if (!(id in modules)) throw new Error(`Unexpected import: ${id}`);
      return modules[id];
    },
    AbortController,
    Uint8Array,
    ArrayBuffer,
    Map,
    Set,
    Promise,
    Error,
  });
  type Player = { start(): Promise<void>; pause(): Promise<void>; resume(): Promise<void>; stop(): Promise<void> };
  type Transport = {
    start(signal: AbortSignal): Promise<{ playbackId: string; sampleRate: number; segmentCount: number; dispatchBelowMs: number; voice: string }>;
    next(playbackId: string, requestId: string, signal: AbortSignal): Promise<{ frames: string[]; done: boolean; segmentIndex: number }>;
    stop(playbackId: string): Promise<void>;
  };
  type Handlers = { onPlaying(): void; onFinished(): void; onError(cause: Error): void };
  const PlayerClass = exports.DshPcmPlayer as new (
    transport: Transport,
    requestId: () => string,
    applyPlaybackMode: () => Promise<void>,
    handlers: Handlers,
  ) => Player;
  return {
    PlayerClass,
    commands,
    writeReleases,
    emitStarted: () => { for (const listener of listeners.get('onStarted') ?? []) listener({ epoch: 1 }); },
  };
}

const tick = () => new Promise<void>((resolve) => { setImmediate(resolve); });

async function waitFor(condition: () => boolean): Promise<void> {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    if (condition()) return;
    await tick();
  }
  assert.fail('Timed out waiting for the controlled Harmony player state.');
}

test('Harmony DSH player accepts a complete two-frame pull at the soft pending watermark', async () => {
  const harness = createHarness();
  const frame = Buffer.from(new Uint8Array(9_600)).toString('base64');
  let pulls = 0;
  const errors: Error[] = [];
  const player = new harness.PlayerClass({
    start: async () => ({ playbackId: 'playback-1', sampleRate: 24_000, segmentCount: 1, dispatchBelowMs: 15_000, voice: 'stella' }),
    next: async () => {
      pulls += 1;
      return { frames: [frame, frame], done: false, segmentIndex: 0 };
    },
    stop: async () => undefined,
  }, () => `request-${pulls}`, async () => undefined, {
    onPlaying: () => undefined,
    onFinished: () => assert.fail('An open stream must not finish.'),
    onError: (cause) => { errors.push(cause); },
  });

  const starting = player.start();
  await waitFor(() => pulls === 5); // 10 * 9,600 = the 96,000-byte soft watermark.
  assert.equal(harness.writeReleases.length, 1);
  harness.emitStarted();
  await starting;

  await player.pause();
  // Completing one native write leaves 86,400 pending. The next response adds 19,200.
  harness.writeReleases[0]?.();
  await tick();
  assert.equal(pulls, 5, 'paused output must not refill from the Host');
  assert.deepEqual(harness.commands, ['pause']);
  await player.resume();
  await waitFor(() => pulls === 6);
  await tick();
  assert.deepEqual(errors, []);
  await player.stop();
  assert.deepEqual(harness.commands, ['pause', 'resume', 'stop']);
});

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { runInNewContext } from 'node:vm';

import ts from 'typescript';

import { dshPlaybackBufferFiles } from '@shared/lib/dsh-playback-policy';
import { PcmStreamChunker, wrapPcmInWav } from '@shared/lib/pcm-stream';

type StatusListener = (status: { currentIndex: number; didJustFinish: boolean }) => void;
type TrackListener = (event: { previousIndex: number; currentIndex: number }) => void;

class FakePlaylist {
  readonly sources: { uri: string }[];
  readonly statusListeners = new Set<StatusListener>();
  readonly trackListeners = new Set<TrackListener>();
  currentIndex = 0;
  currentTime = 0;
  readonly commands: string[] = [];
  destroyed = false;
  nextCalls = 0;

  constructor(sources: { uri: string }[]) {
    this.sources = [...sources];
  }

  get trackCount(): number { return this.sources.length; }
  add(source: { uri: string }): void { this.sources.push(source); }
  addListener(event: string, listener: StatusListener | TrackListener): { remove(): void } {
    const listeners = event === 'trackChanged' ? this.trackListeners : this.statusListeners;
    listeners.add(listener as never);
    return { remove: () => listeners.delete(listener as never) };
  }
  setActiveForLockScreen(): void {}
  clearLockScreenControls(): void {}
  play(): void { this.commands.push('play'); }
  pause(): void { this.commands.push('pause'); }
  clear(): void { this.commands.push('clear'); this.sources.length = 0; }
  next(): void {
    assert.ok(this.currentIndex + 1 < this.sources.length);
    const previousIndex = this.currentIndex;
    this.currentIndex += 1;
    this.nextCalls += 1;
    for (const listener of this.trackListeners) listener({ previousIndex, currentIndex: this.currentIndex });
  }
  destroy(): void { this.commands.push('destroy'); this.destroyed = true; }
  finishCurrent(): void {
    for (const listener of this.statusListeners) listener({ currentIndex: this.currentIndex, didJustFinish: true });
  }
}

function createPlayerHarness(gateSecondWrite = true) {
  const files = new Map<string, Uint8Array>();
  const writes: { uri: string; bytes: Uint8Array }[] = [];
  const playlists: FakePlaylist[] = [];
  let notifyTailWriting: (() => void) | undefined;
  let releaseTailWrite: (() => void) | undefined;
  const tailWriting = new Promise<void>((resolve) => { notifyTailWriting = resolve; });
  const tailWriteGate = new Promise<void>((resolve) => { releaseTailWrite = resolve; });

  class FakeFile {
    readonly uri: string;
    constructor(parent: { uri: string } | string, name?: string) {
      this.uri = typeof parent === 'string' ? parent : `${parent.uri}/${name}`;
    }
    get exists(): boolean { return files.has(this.uri); }
    async write(bytes: Uint8Array): Promise<void> {
      writes.push({ uri: this.uri, bytes });
      if (gateSecondWrite && writes.length === 2) {
        notifyTailWriting?.();
        await tailWriteGate;
      }
      files.set(this.uri, bytes);
    }
    delete(): void { files.delete(this.uri); }
  }

  const source = readFileSync(join(dirname(fileURLToPath(import.meta.url)), 'dsh-pcm-player.ts'), 'utf8');
  const compiled = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText;
  const exports: Record<string, unknown> = {};
  const modules: Record<string, unknown> = {
    'expo-audio': {
      setAudioModeAsync: async () => undefined,
      createAudioPlaylist: ({ sources }: { sources: { uri: string }[] }) => {
        const playlist = new FakePlaylist(sources);
        playlists.push(playlist);
        return playlist;
      },
    },
    'expo-file-system': { File: FakeFile, Paths: { cache: { uri: 'cache' } } },
    'base64-js': { toByteArray: (value: string) => new Uint8Array(Buffer.from(value, 'base64')) },
    '@/lib/audio-session': { PLAYBACK_AUDIO_MODE: {} },
    '@shared/lib/dsh-playback-policy': { dshPlaybackBufferFiles },
    '@shared/lib/pcm-stream': { PcmStreamChunker, wrapPcmInWav },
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
    Date,
    Error,
  });

  type Player = { start(): Promise<void>; pause(): void; resume(): void; stop(): Promise<void> };
  type Transport = {
    start(signal: AbortSignal): Promise<{ playbackId: string; sampleRate: number; segmentCount: number; dispatchBelowMs: number; voice: string }>;
    next(playbackId: string, requestId: string, signal: AbortSignal): Promise<{ frames: string[]; done: boolean; segmentIndex: number }>;
    stop(playbackId: string): Promise<void>;
  };
  type Handlers = { onPlaying(): void; onFinished(): void; onError(cause: Error): void };
  const PlayerClass = exports.DshPcmPlayer as new (transport: Transport, requestId: () => string, handlers: Handlers) => Player;
  return { PlayerClass, writes, playlists, tailWriting, releaseTail: () => releaseTailWrite?.() };
}

const tick = () => new Promise<void>((resolve) => { setImmediate(resolve); });

async function waitFor(condition: () => boolean): Promise<void> {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    if (condition()) return;
    await tick();
  }
  assert.fail('Timed out waiting for the controlled player state.');
}

test('DSH player waits for the final tail write before advancing or finishing', async () => {
  const harness = createPlayerHarness();
  const frames = Array.from({ length: 6 }, (_, index) => new Uint8Array(9_600).fill(index + 1));
  let pull = 0;
  let request = 0;
  let finished = 0;
  let stopped: string | null = null;
  const errors: Error[] = [];
  const player = new harness.PlayerClass({
    start: async () => ({ playbackId: 'playback-1', sampleRate: 24_000, segmentCount: 1, dispatchBelowMs: 15_000, voice: 'stella' }),
    next: async () => {
      const offset = pull * 2;
      pull += 1;
      return {
        frames: frames.slice(offset, offset + 2).map((frame) => Buffer.from(frame).toString('base64')),
        done: pull === 3,
        segmentIndex: 1,
      };
    },
    stop: async (playbackId) => { stopped = playbackId; },
  }, () => `request-${++request}`, {
    onPlaying: () => undefined,
    onFinished: () => { finished += 1; },
    onError: (cause) => { errors.push(cause); },
  });

  await player.start();
  await harness.tailWriting;
  const playlist = harness.playlists[0];
  assert.ok(playlist);
  assert.equal(playlist.sources.length, 1);
  assert.deepEqual(harness.writes.map((write) => write.bytes.byteLength), [48_044, 9_644]);

  // The only native item ends while the final 200 ms WAV is still being written.
  playlist.finishCurrent();
  await tick();
  assert.equal(finished, 0);
  assert.equal(playlist.destroyed, false);
  assert.equal(stopped, null);

  harness.releaseTail();
  await tick();
  assert.equal(playlist.sources.length, 2);
  assert.equal(playlist.nextCalls, 1);
  assert.equal(finished, 0);
  assert.equal(harness.writes[1]?.bytes[44], 6);
  const playedPcm = Buffer.concat(harness.writes.map((write) => Buffer.from(write.bytes.subarray(44))));
  assert.ok(playedPcm.equals(Buffer.concat(frames.map((frame) => Buffer.from(frame)))));

  playlist.finishCurrent();
  await tick();
  assert.equal(finished, 1);
  assert.equal(playlist.destroyed, true);
  assert.equal(stopped, 'playback-1');
  assert.deepEqual(errors, []);
});

test('DSH pause keeps the native position and playback ID, suspends pulls and stops audio before disposal', async () => {
  const harness = createPlayerHarness(false);
  const frame = Buffer.alloc(9_600).toString('base64');
  let starts = 0;
  let pulls = 0;
  let stops = 0;
  let releasePull!: () => void;
  const gate = new Promise<void>((resolve) => { releasePull = resolve; });
  const player = new harness.PlayerClass({
    start: async () => {
      starts++;
      return { playbackId: 'original', sampleRate: 24_000, segmentCount: 1, dispatchBelowMs: 0, voice: 'stella' };
    },
    next: async (id) => {
      assert.equal(id, 'original');
      if (++pulls === 4) await gate;
      return { frames: [frame, frame], done: false, segmentIndex: 0 };
    },
    stop: async () => { stops++; },
  }, () => `request-${pulls}`, {
    onPlaying() {}, onFinished: () => assert.fail('Unexpected end of playback'), onError: assert.fail,
  });
  await player.start();
  await waitFor(() => pulls === 4);
  const playlist = harness.playlists[0]!;
  playlist.currentTime = 0.42;
  player.pause();
  assert.deepEqual(playlist.commands, ['play', 'pause']);
  releasePull();
  await tick();
  assert.equal(pulls, 4, 'finish an in-flight batch but do not fetch more');
  assert.equal(stops, 0);
  player.resume();
  await waitFor(() => pulls > 4);
  assert.equal(starts, 1);
  assert.equal(harness.playlists.length, 1);
  assert.equal(playlist.currentTime, 0.42);
  assert.equal(playlist.nextCalls, 0);
  assert.deepEqual(playlist.commands, ['play', 'pause', 'play']);
  const stopping = player.stop();
  assert.deepEqual(playlist.commands.slice(-3), ['pause', 'clear', 'destroy']);
  await stopping;
  assert.equal(stops, 1);
  player.resume();
  assert.equal(playlist.commands.at(-1), 'destroy');
});

test('a late final WAV cannot restart paused speech or skip a track already selected by iOS', async () => {
  const harness = createPlayerHarness();
  let pulls = 0;
  let finished = 0;
  const frame = Buffer.alloc(9_600).toString('base64');
  const player = new harness.PlayerClass({
    start: async () => ({ playbackId: 'tail', sampleRate: 24_000, segmentCount: 1, dispatchBelowMs: 0, voice: 'stella' }),
    next: async () => ({ frames: [frame, frame], done: ++pulls === 3, segmentIndex: 0 }),
    stop: async () => undefined,
  }, () => `request-${pulls}`, {
    onPlaying() {}, onFinished: () => { finished++; }, onError: assert.fail,
  });
  await player.start();
  await harness.tailWriting;
  const playlist = harness.playlists[0]!;
  playlist.finishCurrent();
  player.pause();
  harness.releaseTail();
  await tick();
  assert.equal(playlist.sources.length, 2);
  assert.deepEqual(playlist.commands, ['play', 'pause']);
  assert.equal(finished, 0);
  playlist.currentIndex = 1;
  player.resume();
  assert.equal(playlist.nextCalls, 0);
  assert.deepEqual(playlist.commands, ['play', 'pause', 'play']);
  playlist.finishCurrent();
  await tick();
  assert.equal(finished, 1);
});

test('DSH player pauses at the Host look-ahead and resumes after track changes without overlapping pulls', async () => {
  const harness = createPlayerHarness(false);
  const frame = Buffer.from(new Uint8Array(9_600)).toString('base64');
  let pull = 0;
  let activePulls = 0;
  let maxActivePulls = 0;
  let notifyDeferredPull: (() => void) | undefined;
  let releaseDeferredPull: (() => void) | undefined;
  const deferredPullStarted = new Promise<void>((resolve) => { notifyDeferredPull = resolve; });
  const deferredPullGate = new Promise<void>((resolve) => { releaseDeferredPull = resolve; });
  const errors: Error[] = [];
  const player = new harness.PlayerClass({
    start: async () => ({ playbackId: 'playback-buffer', sampleRate: 24_000, segmentCount: 2, dispatchBelowMs: 15_000, voice: 'stella' }),
    next: async () => {
      pull += 1;
      activePulls += 1;
      maxActivePulls = Math.max(maxActivePulls, activePulls);
      try {
        if (pull === 41) {
          notifyDeferredPull?.();
          await deferredPullGate;
        }
        return { frames: [frame, frame], done: false, segmentIndex: 0 };
      } finally {
        activePulls -= 1;
      }
    },
    stop: async () => undefined,
  }, () => `buffer-request-${pull}`, {
    onPlaying: () => undefined,
    onFinished: () => assert.fail('An open stream must not finish.'),
    onError: (cause) => { errors.push(cause); },
  });

  await player.start();
  await waitFor(() => pull === 40 && harness.playlists[0]?.sources.length === 16);
  const playlist = harness.playlists[0]!;
  await tick();
  assert.equal(pull, 40, 'The 16-file high watermark must stop network pulls.');
  assert.equal(maxActivePulls, 1);

  playlist.next();
  await deferredPullStarted;
  playlist.next(); // A track change during an in-flight pull must not be lost.
  releaseDeferredPull?.();
  await waitFor(() => pull === 45 && playlist.sources.length === 18);
  await tick();
  assert.equal(pull, 45);
  assert.equal(playlist.currentIndex, 2);
  assert.equal(maxActivePulls, 1);
  assert.deepEqual(errors, []);
  await player.stop();
});

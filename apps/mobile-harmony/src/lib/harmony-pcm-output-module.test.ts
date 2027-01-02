import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { runInNewContext } from 'node:vm';

import ts from 'typescript';

const MODULE_SOURCE = resolve(
  dirname(fileURLToPath(import.meta.url)),
  '../../modules/harmony-pcm-output/harmony/library/src/main/ets/HarmonyPcmOutputModule.ets',
);

const PREBUFFER_BYTES = 96_000;

type WriteDataCallback = (buffer: ArrayBuffer) => number;
type NativeFunction = (...args: unknown[]) => Promise<unknown>;

class FakeDefinition {
  readonly functions = new Map<string, NativeFunction>();
  name(_value: string): this { return this; }
  constant(_key: string, _value: unknown): this { return this; }
  events(_names: string[]): this { return this; }
  asyncFunction(name: string, fn: unknown): this {
    assert.equal(typeof fn, 'function', 'expected ExpoFunction.typed1 to pass through the async function');
    this.functions.set(name, fn as NativeFunction);
    return this;
  }
  onBackground(_fn: unknown): this { return this; }
  onForeground(_fn: unknown): this { return this; }
  onPrepareForReload(_fn: unknown): this { return this; }
  onDestroy(_fn: unknown): this { return this; }
}

async function createModuleHarness() {
  let writeData: WriteDataCallback | null = null;
  let drainCalls = 0;
  let rendererStarts = 0;
  let fakeNow = 10_000;
  const fakeDate = { now: () => fakeNow };
  const fakeRenderer = {
    setSpeed: (_rate: number) => undefined,
    on: (event: string, callback: WriteDataCallback) => {
      if (event === 'writeData') writeData = callback;
    },
    off: (_event: string) => undefined,
    start: async () => { rendererStarts += 1; },
    pause: async () => undefined,
    stop: async () => undefined,
    release: async () => { await Promise.resolve(); },
    drain: async () => { drainCalls += 1; },
  };
  const fakeSession = {
    setAVMetadata: async () => undefined,
    on: (_event: string, _listener: unknown) => undefined,
    activate: async () => undefined,
    setAVPlaybackState: async () => undefined,
    deactivate: async () => undefined,
    destroy: async () => undefined,
  };
  class FakeExpoModule {
    readonly context: unknown;
    readonly sentEvents: { name: string; payload: { epoch: number; state?: string } }[] = [];
    constructor(context: unknown) { this.context = context; }
    sendEvent(name: string, payload: { epoch: number; state?: string }): void {
      this.sentEvents.push({ name, payload });
    }
  }

  const source = readFileSync(MODULE_SOURCE, 'utf8');
  const compiled = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText;
  const exports: Record<string, unknown> = {};
  const modules: Record<string, unknown> = {
    '@expo-harmony/expo-modules-core': {
      ExpoFunction: { typed1: (_type: unknown, fn: unknown) => fn },
      ExpoModule: FakeExpoModule,
      ExpoModuleDefinition: FakeDefinition,
      ExpoValueTypes: { number: () => ({}), arrayBuffer: () => ({}) },
    },
    '@kit.AudioKit': {
      audio: {
        AudioSamplingRate: { SAMPLE_RATE_24000: 24_000 },
        AudioChannel: { CHANNEL_1: 1 },
        AudioSampleFormat: { SAMPLE_FORMAT_S16LE: 1 },
        AudioEncodingType: { ENCODING_TYPE_RAW: 0 },
        StreamUsage: { STREAM_USAGE_MEDIA: 1 },
        AudioDataCallbackResult: { INVALID: -1, VALID: 0 },
        createAudioRenderer: async () => fakeRenderer,
      },
    },
    '@kit.AVSessionKit': {
      avSession: {
        PlaybackState: { PLAYBACK_STATE_PLAY: 1, PLAYBACK_STATE_PAUSE: 2 },
        createAVSession: async () => fakeSession,
      },
    },
    '@kit.AbilityKit': {
      wantAgent: {
        OperationType: { START_ABILITY: 1 },
        WantAgentFlags: { UPDATE_PRESENT_FLAG: 1 },
        getWantAgent: async () => ({}),
      },
    },
    '@kit.BackgroundTasksKit': {
      backgroundTaskManager: {
        startBackgroundRunning: async () => undefined,
        stopBackgroundRunning: async () => undefined,
      },
    },
    '@kit.BasicServicesKit': {},
  };
  runInNewContext(compiled, {
    exports,
    require: (id: string) => {
      if (!(id in modules)) throw new Error('Unexpected import: ' + id);
      return modules[id];
    },
    Uint8Array,
    ArrayBuffer,
    Promise,
    Date: fakeDate,
    Number,
    Error,
    String,
  });
  type ModuleInstance = {
    definition(): FakeDefinition;
    sentEvents: { name: string; payload: { epoch: number; state?: string } }[];
  };
  const ModuleClass = exports.HarmonyPcmOutputModule as new (context: unknown) => ModuleInstance;
  const instance = new ModuleClass({ uiAbilityContext: { abilityInfo: { bundleName: 'test', name: 'EntryAbility' } } });
  const definition = instance.definition();
  const call = (name: string, ...args: unknown[]): Promise<unknown> => {
    const fn = definition.functions.get(name);
    assert.ok(fn, 'native function ' + name + ' is registered');
    return fn(...args);
  };
  return {
    call,
    instance,
    advanceTime: (ms: number) => { fakeNow += ms; },
    emitWriteData: (byteLength: number) => {
      const cb = writeData as WriteDataCallback | null;
      assert.ok(cb, 'writeData callback is registered');
      const buffer = new ArrayBuffer(byteLength);
      const result = cb(buffer);
      return { result, bytes: [...new Uint8Array(buffer)] };
    },
    stats: () => ({ drainCalls, rendererStarts }),
  };
}

const tick = () => new Promise<void>((resolve) => { setImmediate(resolve); });

async function waitFor(condition: () => boolean): Promise<void> {
  for (let attempt = 0; attempt < 200; attempt += 1) {
    if (condition()) return;
    await tick();
  }
  assert.fail('Timed out waiting for HarmonyPcmOutputModule state.');
}

function pcmBytes(count: number, seed: number): Uint8Array {
  return new Uint8Array(count).map((_, index) => (index * 7 + seed) % 256);
}

test('native renderer waits for the 2s prebuffer before starting output', async () => {
  const harness = await createModuleHarness();
  await harness.call('start', 1);

  await harness.call('write', pcmBytes(40_000, 1).buffer);
  await tick();
  await tick();
  assert.equal(harness.stats().rendererStarts, 0, 'must not start renderer before prebuffer threshold');

  await harness.call('write', pcmBytes(PREBUFFER_BYTES - 40_000, 2).buffer);
  await waitFor(() => harness.instance.sentEvents.filter((e) => e.name === 'onStarted').length === 1);
  assert.equal(harness.emitWriteData(4_096).result, 0);
  await harness.call('stop');
});

test('native underrun closes the gate and rebuffers a full pool instead of dripping small chunks', async () => {
  const harness = await createModuleHarness();
  await harness.call('start', 1);
  const initial = pcmBytes(PREBUFFER_BYTES, 3); // 96,000 bytes
  await harness.call('write', initial.buffer);
  await waitFor(() => harness.stats().rendererStarts === 1);

  // Emit 23 full frames of 4,096 bytes = 94,208 bytes consumed, 1,792 bytes remain.
  const consumed: number[] = [];
  for (let i = 0; i < 23; i += 1) {
    const slice = harness.emitWriteData(4_096);
    assert.equal(slice.result, 0);
    consumed.push(...slice.bytes);
  }
  assert.deepEqual(consumed, [...initial.slice(0, 94_208)]);
  // Remaining 1,792 bytes < 4,096 frame -> underrun closes the gate.
  assert.equal(harness.emitWriteData(4_096).result, -1);

  // Feed 10 KB (enough for one frame, still below 96 KB pool): gate stays closed (no drip-feeding).
  const refillA = pcmBytes(10_000, 9);
  await harness.call('write', refillA.buffer);
  assert.equal(harness.emitWriteData(4_096).result, -1);

  // Feed up to PREBUFFER_BYTES: gate opens and resumes with the exact contiguous byte stream.
  const alreadyHeld = 1_792 + 10_000;
  const refillB = pcmBytes(PREBUFFER_BYTES - alreadyHeld, 21);
  await harness.call('write', refillB.buffer);
  const resumed = harness.emitWriteData(4_096);
  assert.equal(resumed.result, 0);
  const expectedRemaining = Buffer.concat([
    Buffer.from(initial.slice(94_208)),
    Buffer.from(refillA),
    Buffer.from(refillB),
  ]);
  assert.deepEqual(resumed.bytes, [...expectedRemaining.subarray(0, 4_096)]);
  await harness.call('stop');
});

test('native rebuffering opens after timeout when a full frame exists on a slow link', async () => {
  const harness = await createModuleHarness();
  await harness.call('start', 1);
  await harness.call('write', pcmBytes(PREBUFFER_BYTES, 7).buffer);
  await waitFor(() => harness.stats().rendererStarts === 1);
  // Drain to 0 bytes in three 32,000-byte callbacks.
  assert.equal(harness.emitWriteData(32_000).result, 0);
  assert.equal(harness.emitWriteData(32_000).result, 0);
  assert.equal(harness.emitWriteData(32_000).result, 0);
  assert.equal(harness.emitWriteData(4_096).result, -1);

  await harness.call('write', pcmBytes(8_000, 11).buffer);
  assert.equal(harness.emitWriteData(4_096).result, -1, 'before timeout it must keep buffering');
  harness.advanceTime(3_100);
  assert.equal(harness.emitWriteData(4_096).result, 0, 'after timeout with a full frame available it resumes');
  await harness.call('stop');
});

test('short input below prebuffer threshold starts and drains cleanly on finish()', async () => {
  const harness = await createModuleHarness();
  await harness.call('start', 1);
  const pcm = pcmBytes(5_000, 4);
  await harness.call('write', pcm.buffer);
  await tick();
  assert.equal(harness.stats().rendererStarts, 0);

  const finishing = harness.call('finish');
  await waitFor(() => harness.stats().rendererStarts === 1);
  const last = harness.emitWriteData(4_096);
  assert.equal(last.result, 0);
  assert.deepEqual(last.bytes.slice(0, 4_096), [...pcm.slice(0, 4_096)]);

  const tail = harness.emitWriteData(4_096);
  assert.equal(tail.result, 0);
  assert.deepEqual(tail.bytes.slice(0, 904), [...pcm.slice(4_096)]);
  assert.ok(tail.bytes.slice(904).every((b) => b === 0));
  assert.equal(harness.emitWriteData(4_096).result, -1);

  await finishing;
  await waitFor(() => harness.instance.sentEvents.some((e) => e.name === 'onFinished'));
  assert.equal(harness.stats().drainCalls, 1);
});

test('pause during prebuffer keeps renderer stopped until resume and enough water', async () => {
  const harness = await createModuleHarness();
  await harness.call('start', 1);
  await harness.call('write', pcmBytes(20_000, 12).buffer);
  await harness.call('pause');
  await harness.call('write', pcmBytes(100_000, 13).buffer);
  await tick();
  await tick();
  assert.equal(harness.stats().rendererStarts, 0, 'paused output must not auto-start');

  await harness.call('resume');
  await waitFor(() => harness.stats().rendererStarts === 1);
  assert.equal(harness.emitWriteData(4_096).result, 0);
  await harness.call('stop');
});

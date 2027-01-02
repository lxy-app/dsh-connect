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
  let released = false;
  let rendererStarts = 0;
  const fakeRenderer = {
    setSpeed: (_rate: number) => undefined,
    on: (event: string, callback: WriteDataCallback) => {
      if (event === 'writeData') writeData = callback;
    },
    off: (_event: string) => undefined,
    start: async () => { rendererStarts += 1; },
    pause: async () => undefined,
    stop: async () => undefined,
    release: async () => { released = true; },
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
    emitWriteData: (byteLength: number) => {
      assert.ok(writeData, 'writeData callback is registered');
      const buffer = new ArrayBuffer(byteLength);
      const result = writeData(buffer);
      return { result, bytes: [...new Uint8Array(buffer)] };
    },
    stats: () => ({ drainCalls, released, rendererStarts }),
  };
}

const tick = () => new Promise<void>((resolve) => { setImmediate(resolve); });

async function waitFor(condition: () => boolean): Promise<void> {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    if (condition()) return;
    await tick();
  }
  assert.fail('Timed out waiting for HarmonyPcmOutputModule state.');
}

test('native fill holds partial streaming PCM and returns INVALID without consuming or padding silence', async () => {
  const harness = await createModuleHarness();
  await harness.call('start', 1);

  const prefix = new Uint8Array(1_000).map((_, index) => (index % 200) + 1);
  await harness.call('write', prefix.buffer);

  // 1,000 < 4,096: must return INVALID and leave the 1,000 bytes untouched in the native queue.
  const starved = harness.emitWriteData(4_096);
  assert.equal(starved.result, -1);

  const more = new Uint8Array(10_000).map((_, index) => ((index + 50) % 200) + 1);
  await harness.call('write', more.buffer);
  const filled = harness.emitWriteData(4_096);
  assert.equal(filled.result, 0);
  assert.deepEqual(filled.bytes.slice(0, 1_000), [...prefix]);
  assert.deepEqual(filled.bytes.slice(1_000), [...more.slice(0, 3_096)]);

  // Still unplayed tail (4,808 bytes) is non-empty: drain explicitly via stop.
  await harness.call('stop');
  assert.equal(harness.stats().released, true);
});

test('native fill returns INVALID on empty streaming queue and does not wake queueing silence', async () => {
  const harness = await createModuleHarness();
  await harness.call('start', 1);
  assert.equal(harness.emitWriteData(4_096).result, -1);
  await harness.call('write', new Uint8Array(5_000).fill(7).buffer);
  assert.equal(harness.emitWriteData(4_096).result, 0);
  // Remaining 904 bytes are held, next callback must be INVALID instead of a padded VALID block.
  assert.equal(harness.emitWriteData(4_096).result, -1);
  await harness.call('stop');
});

test('native finish pads only the final partial frame, drains once and emits onFinished', async () => {
  const harness = await createModuleHarness();
  await harness.call('start', 1);
  const pcm = new Uint8Array(5_000).map((_, index) => index % 251);
  await harness.call('write', pcm.buffer);
  assert.equal(harness.emitWriteData(4_096).result, 0);
  // 904 bytes remain unplayed.

  const finishing = harness.call('finish');
  await tick();
  assert.equal(harness.stats().drainCalls, 0, 'drain must wait for the final partial frame to be handed over');

  const last = harness.emitWriteData(4_096);
  assert.equal(last.result, 0);
  assert.deepEqual(last.bytes.slice(0, 904), [...pcm.slice(4_096)]);
  assert.ok(last.bytes.slice(904).every((byte) => byte === 0));

  // Subsequent callbacks after finish must return INVALID while drain completes.
  assert.equal(harness.emitWriteData(4_096).result, -1);
  await finishing;
  await waitFor(() => harness.instance.sentEvents.some((event) => event.name === 'onFinished'));
  assert.equal(harness.stats().drainCalls, 1);
  const finished = harness.instance.sentEvents.find((event) => event.name === 'onFinished');
  assert.equal(finished?.payload.epoch, 1);
});

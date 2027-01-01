import assert from 'node:assert/strict';
import test from 'node:test';

import { DshSpeechQueue, type SequentialDshPlayerHandlers } from '@shared/lib/dsh-speech-queue';
import type { MobileSpeechTarget } from '@shared/types/mobile';

type FakePlayer = {
  target: MobileSpeechTarget;
  handlers: SequentialDshPlayerHandlers;
  started: boolean;
  paused: number;
  stopped: number;
  startImpl(): Promise<void>;
  start(): Promise<void>;
  pause(): void;
  resume(): void;
  stop(): Promise<void>;
};

function harness(targetCount: number, failStartIds: readonly string[] = []) {
  const targets: MobileSpeechTarget[] = Array.from({ length: targetCount }, (_, i) => ({
    deviceId: 'd', workspaceId: 'w', sessionId: 's', messageId: `m${i + 1}`,
  }));
  const players: FakePlayer[] = [];
  const events: string[] = [];
  let generationValid = true;
  let active: FakePlayer | null = null;
  let paused = false;

  const makeQueue = () => new DshSpeechQueue<FakePlayer>(targets, {
    isCurrent: () => generationValid,
    isSkippableError: (cause) => cause instanceof Error && cause.message.startsWith('skippable:'),
    getActivePlayer: () => active,
    setActivePlayer: (player) => { active = player; },
    isPaused: () => paused,
    onSegmentPlaying: () => { events.push('status:playing'); },
    onAllFinished: () => { events.push('all-finished'); active = null; },
    onFatalCleanup: () => { events.push('cleanup'); },
    onAsyncError: (cause) => { events.push(`async-error:${cause.message}`); active = null; },
    createPlayer: (target, handlers) => {
      const player: FakePlayer = {
        target, handlers, started: false, paused: 0, stopped: 0,
        async startImpl() { if (failStartIds.includes(target.messageId)) throw new Error(`start-fail:${target.messageId}`); player.started = true; handlers.onPlaying(); },
        async start() { return player.startImpl(); },
        pause() { player.paused += 1; paused = true; },
        resume() { paused = false; },
        async stop() { player.stopped += 1; },
      };
      players.push(player);
      return player;
    },
  });

  return {
    players, events, targets, makeQueue,
    invalidate() { generationValid = false; },
    setPaused(value: boolean) { paused = value; },
    get active() { return active; },
  };
}

test('DSH speech queue resolves after first segment starts and chains all replies in order on finish', async () => {
  const h = harness(3);
  const queue = h.makeQueue();
  await queue.start();
  assert.equal(h.players.length, 1);
  assert.equal(h.players[0]?.target.messageId, 'm1');
  assert.deepEqual(h.events, ['status:playing']);

  // Finishing message 1 starts message 2; queue stays alive.
  h.players[0]?.handlers.onFinished();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(h.players.length, 2);
  assert.equal(h.players[1]?.target.messageId, 'm2');
  assert.equal(h.events.includes('all-finished'), false);

  h.players[1]?.handlers.onFinished();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(h.players.length, 3);
  assert.equal(h.players[2]?.target.messageId, 'm3');

  h.players[2]?.handlers.onFinished();
  assert.deepEqual(h.events.at(-1), 'all-finished');
  assert.equal(h.active, null);
});

test('late finish or failure from a cancelled queue never advances to later messages', async () => {
  const h = harness(3);
  const queue = h.makeQueue();
  await queue.start();
  const first = h.players[0];
  assert.ok(first);
  queue.cancel();
  h.invalidate();
  first.handlers.onFinished();
  first.handlers.onError(new Error('late'));
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(h.players.length, 1);
  assert.deepEqual(h.events, ['status:playing']);
});

test('pause during message transition is carried into the next player instead of resuming sound', async () => {
  const h = harness(2);
  const queue = h.makeQueue();
  await queue.start();
  h.setPaused(true);
  h.players[0]?.handlers.onFinished();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(h.players.length, 2);
  assert.equal(h.players[1]?.paused, 1);
  assert.deepEqual(h.events, ['status:playing']); // status not flipped back to playing
});

test('failure starting a later message stops the sequence and surfaces one async error', async () => {
  const h = harness(3);
  const queue = h.makeQueue();
  await queue.start();
  const originalCreate = h.players[0];
  assert.ok(originalCreate);
  h.players[0].handlers.onFinished();
  await new Promise((resolve) => setImmediate(resolve));
  // Inject failure on message 2 manually through its handlers (start itself resolved).
  h.players[1]?.handlers.onError(new Error('boom'));
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(h.events, ['status:playing', 'status:playing', 'cleanup', 'async-error:boom']);
  // Further late callbacks cannot start message 3.
  h.players[0].handlers.onFinished();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(h.players.length, 2);
});

test('initial start failure rejects start() and runs cleanup once without async alert duplication', async () => {
  const h = harness(2, ['m1']);
  const queue = h.makeQueue();
  await assert.rejects(queue.start(), /start-fail:m1/);
  assert.deepEqual(h.events, ['cleanup']);
  assert.equal(h.players.length, 1);
  assert.equal(h.active, null);
});

test('later segment start rejection is caught inside the chain and reported via onAsyncError', async () => {
  const h = harness(3, ['m2']);
  const queue = h.makeQueue();
  await queue.start();
  h.players[0]?.handlers.onFinished();
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(h.events, ['status:playing', 'cleanup', 'async-error:start-fail:m2']);
  assert.equal(h.players.length, 2);
});

test('empty target list settles cleanly without creating a player', async () => {
  const h = harness(0);
  await h.makeQueue().start();
  assert.equal(h.players.length, 0);
  assert.deepEqual(h.events, ['all-finished']);
});

test('skippable empty/missing message segments are skipped without aborting remaining replies', async () => {
  type P = { start(): Promise<void>; pause(): void; resume(): void; stop(): Promise<void> };
  const ids = ['m1', 'm2', 'm3'];
  let active: P | null = null;
  const played: string[] = [];
  const events: string[] = [];
  const handlersList: SequentialDshPlayerHandlers[] = [];
  const queue = new DshSpeechQueue<P>(ids.map((messageId) => ({ deviceId: 'd', workspaceId: 'w', sessionId: 's', messageId })), {
    isCurrent: () => true,
    isSkippableError: (cause) => cause instanceof Error && cause.message.startsWith('skippable:'),
    getActivePlayer: () => active,
    setActivePlayer: (player) => { active = player; },
    isPaused: () => false,
    onSegmentPlaying: () => events.push('playing'),
    onAllFinished: () => events.push('all-finished'),
    onFatalCleanup: () => events.push('cleanup'),
    onAsyncError: (cause) => events.push(`err:${cause.message}`),
    createPlayer: (target, handlers) => {
      handlersList.push(handlers);
      const player: P = {
        async start() {
          if (target.messageId === 'm2') throw new Error('skippable:speech_empty');
          played.push(target.messageId);
          handlers.onPlaying();
        },
        pause() {},
        resume() {},
        async stop() {},
      };
      return player;
    },
  });
  await queue.start();
  assert.deepEqual(played, ['m1']);
  handlersList[0]?.onFinished();
  await new Promise((resolve) => setImmediate(resolve));
  // m2 threw skippable:speech_empty during start() and was skipped straight to m3.
  assert.deepEqual(played, ['m1', 'm3']);
  assert.deepEqual(events, ['playing', 'playing']);
  handlersList[2]?.onFinished();
  assert.equal(events.at(-1), 'all-finished');
  assert.equal(events.includes('cleanup'), false);
});

test('skippable error on the very first segment auto-advances without rejecting start()', async () => {
  type P = { start(): Promise<void>; pause(): void; resume(): void; stop(): Promise<void> };
  let active: P | null = null;
  const played: string[] = [];
  const handlersList: SequentialDshPlayerHandlers[] = [];
  const queue = new DshSpeechQueue<P>(['m0', 'm1'].map((messageId) => ({ deviceId: 'd', workspaceId: 'w', sessionId: 's', messageId })), {
    isCurrent: () => true,
    isSkippableError: (cause) => cause instanceof Error && cause.message === 'skippable:empty',
    getActivePlayer: () => active,
    setActivePlayer: (player) => { active = player; },
    isPaused: () => false,
    onSegmentPlaying: () => undefined,
    onAllFinished: () => { played.push('done'); },
    onFatalCleanup: () => { played.push('cleanup'); },
    onAsyncError: () => { played.push('async-error'); },
    createPlayer: (target, handlers) => {
      handlersList.push(handlers);
      return {
        async start() {
          if (target.messageId === 'm0') throw new Error('skippable:empty');
          played.push('m1-started');
        },
        pause() {}, resume() {}, async stop() {},
      };
    },
  });
  await queue.start();
  assert.deepEqual(played, ['m1-started']);
  handlersList[1]?.onFinished();
  assert.ok(played.includes('done'));
  assert.equal(played.includes('cleanup'), false);
});

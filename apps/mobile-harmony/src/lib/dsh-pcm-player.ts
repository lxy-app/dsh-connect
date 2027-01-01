import { toByteArray } from 'base64-js';

import { HarmonyPcmOutputNative } from '../../modules/harmony-pcm-output';
import type { MobileSpeechPlaybackNext, MobileSpeechPlaybackStart } from '@shared/types/mobile';

export interface DshPcmTransport {
  start(signal: AbortSignal): Promise<MobileSpeechPlaybackStart>;
  next(playbackId: string, requestId: string, signal: AbortSignal): Promise<MobileSpeechPlaybackNext>;
  stop(playbackId: string): Promise<void>;
}

type Handlers = {
  onPlaying: () => void;
  onFinished: () => void;
  onError: (cause: Error) => void;
};

type Subscription = { remove(): void };
const MAX_PENDING_BYTES = 96_000;
const MAX_PULL_BATCH_BYTES = 2 * 24 * 1024;
const MAX_PENDING_BYTES_WITH_PULL = MAX_PENDING_BYTES + MAX_PULL_BATCH_BYTES;
const MAX_AUDIO_BYTES = 64 * 1024 * 1024;

/** Harmony native PCM renderer with bounded, pull-driven DSH audio input. */
export class DshPcmPlayer {
  private readonly controller = new AbortController();
  private readonly listeners: Subscription[] = [];
  private playbackId: string | null = null;
  private nativeEpoch: number | null = null;
  private writeTail: Promise<void> = Promise.resolve();
  private pendingBytes = 0;
  private audioBytes = 0;
  private pulling = false;
  private paused = false;
  private inputFinished = false;
  private stopped = false;
  private failed = false;
  private startSettled = false;
  private startResolve: (() => void) | null = null;
  private startReject: ((cause: Error) => void) | null = null;
  private startPromise: Promise<void> = Promise.resolve();

  constructor(
    private readonly transport: DshPcmTransport,
    private readonly requestId: () => string,
    private readonly applyPlaybackMode: () => Promise<void>,
    private readonly handlers: Handlers,
  ) {}

  static get isAvailable(): boolean { return HarmonyPcmOutputNative.isAvailable; }

  async start(): Promise<void> {
    if (!DshPcmPlayer.isAvailable) throw new Error('鸿蒙连续 PCM 播放模块尚未安装。');
    this.startPromise = new Promise<void>((resolve, reject) => {
      this.startResolve = resolve;
      this.startReject = reject;
    });
    void this.startPromise.catch(() => undefined);
    try {
      await this.applyPlaybackMode();
      const started = await this.transport.start(this.controller.signal);
      this.playbackId = started.playbackId;
      if (this.stopped) {
        void this.transport.stop(started.playbackId).catch(() => undefined);
        await this.startPromise;
      }
      if (started.sampleRate !== 24_000) throw new Error('当前鸿蒙 PCM 输出只支持 24 kHz 音频。');
      this.nativeEpoch = await HarmonyPcmOutputNative.start(1);
      this.listeners.push(
        HarmonyPcmOutputNative.addListener('onStarted', (event) => {
          if (this.stopped || this.failed || event.epoch !== this.nativeEpoch) return;
          this.resolveStart();
          this.handlers.onPlaying();
        }),
        HarmonyPcmOutputNative.addListener('onFinished', (event) => {
          if (this.stopped || this.failed || event.epoch !== this.nativeEpoch) return;
          void this.stop().then(() => this.handlers.onFinished());
        }),
        HarmonyPcmOutputNative.addListener('onError', (event) => {
          if (event.epoch === this.nativeEpoch) this.fail(new Error(event.message || '鸿蒙音频输出失败。'));
        }),
      );
      void this.pull();
      await this.startPromise;
    } catch (cause) {
      const error = cause instanceof Error ? cause : new Error('DSH 语音初始化失败。');
      await this.stop();
      throw error;
    }
  }

  async pause(): Promise<void> {
    if (this.nativeEpoch === null || this.paused || this.stopped || this.failed) return;
    this.paused = true;
    try {
      await HarmonyPcmOutputNative.pause();
    } catch (cause) {
      this.paused = false;
      void this.pull();
      throw cause;
    }
  }

  async resume(): Promise<void> {
    if (this.nativeEpoch === null || !this.paused || this.stopped || this.failed) return;
    await HarmonyPcmOutputNative.resume();
    this.paused = false;
    void this.pull();
  }

  async stop(): Promise<void> {
    if (this.stopped) return;
    this.stopped = true;
    this.controller.abort();
    const playbackId = this.playbackId;
    this.playbackId = null;
    if (playbackId) void this.transport.stop(playbackId).catch(() => undefined);
    if (!this.startSettled) this.rejectStart(new Error('播放已停止。'));
    for (const listener of this.listeners.splice(0)) listener.remove();
    await HarmonyPcmOutputNative.stop();
  }

  private async pull(): Promise<void> {
    if (this.pulling || this.paused || this.stopped || this.failed || this.inputFinished) return;
    this.pulling = true;
    try {
      while (!this.paused && !this.stopped && !this.failed && !this.inputFinished && this.pendingBytes < MAX_PENDING_BYTES) {
        const playbackId = this.playbackId;
        if (!playbackId) throw new Error('DSH 播放会话尚未建立。');
        const result = await this.transport.next(playbackId, this.requestId(), this.controller.signal);
        for (const frame of result.frames) this.enqueue(toByteArray(frame));
        if (result.done) await this.finishInput();
      }
    } catch (cause) {
      this.fail(cause instanceof Error ? cause : new Error('DSH 音频流读取失败。'));
    } finally {
      this.pulling = false;
    }
  }

  private enqueue(pcm: Uint8Array): void {
    if (this.stopped || this.failed || this.inputFinished || pcm.byteLength === 0) return;
    this.audioBytes += pcm.byteLength;
    if (this.audioBytes > MAX_AUDIO_BYTES) throw new Error('朗读音频超过 64 MiB 安全上限。');
    // pull() may add one whole two-frame response after crossing the soft watermark.
    if (this.pendingBytes + pcm.byteLength > MAX_PENDING_BYTES_WITH_PULL) throw new Error('朗读音频到达速度超过设备播放能力。');
    this.pendingBytes += pcm.byteLength;
    const buffer = pcm.buffer.slice(pcm.byteOffset, pcm.byteOffset + pcm.byteLength) as ArrayBuffer;
    this.writeTail = this.writeTail.then(async () => {
      if (!this.stopped && !this.failed) await HarmonyPcmOutputNative.write(buffer);
    }).finally(() => {
      this.pendingBytes -= pcm.byteLength;
      if (!this.stopped && !this.failed && !this.inputFinished) void this.pull();
    });
    void this.writeTail.catch((cause) => this.fail(cause instanceof Error ? cause : new Error('鸿蒙 PCM 音频写入失败。')));
  }

  private async finishInput(): Promise<void> {
    if (this.stopped || this.failed || this.inputFinished) return;
    this.inputFinished = true;
    await this.writeTail;
    if (this.audioBytes === 0) throw new Error('DSH 未返回可播放的音频。');
    await HarmonyPcmOutputNative.finish();
  }

  private fail(cause: Error): void {
    if (this.stopped || this.failed) return;
    this.failed = true;
    if (this.startSettled) this.handlers.onError(cause);
    else this.rejectStart(cause);
    void this.stop();
  }

  private resolveStart(): void {
    if (this.startSettled) return;
    this.startSettled = true;
    this.startResolve?.();
  }

  private rejectStart(cause: Error): void {
    if (this.startSettled) return;
    this.startSettled = true;
    this.startReject?.(cause);
  }
}

import { createAudioPlaylist, setAudioModeAsync, type AudioPlaylist } from 'expo-audio';
import { File, Paths } from 'expo-file-system';
import { toByteArray } from 'base64-js';

import { PLAYBACK_AUDIO_MODE } from '@/lib/audio-session';
import { dshPlaybackBufferFiles } from '@shared/lib/dsh-playback-policy';
import { PcmStreamChunker, wrapPcmInWav } from '@shared/lib/pcm-stream';
import type { MobileSpeechPlaybackStart, MobileSpeechPlaybackNext } from '@shared/types/mobile';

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

const MAX_AUDIO_BYTES = 64 * 1024 * 1024;

/** Pause the local queue without cancelling the Host's pull-driven PCM stream. */
export class DshPcmPlayer {
  private readonly controller = new AbortController();
  private playlist: AudioPlaylist | null = null;
  private playbackId: string | null = null;
  private sampleRate = 24_000;
  private chunker = new PcmStreamChunker(this.sampleRate * 2);
  private bufferedWavFiles = dshPlaybackBufferFiles(0);
  private writeQueue: Promise<void> = Promise.resolve();
  private readonly files = new Map<number, string>();
  private queuedCount = 0;
  private fileSequence = 0;
  private requestSequence = 0;
  private audioBytes = 0;
  private inputFinished = false;
  private finalizingInput = false;
  private waitingAfter: number | null = null;
  private paused = false;
  private pulling = false;
  private stopped = false;
  private failed = false;
  private started = false;
  private startSettled = false;
  private startResolve: (() => void) | null = null;
  private startReject: ((cause: Error) => void) | null = null;
  private startPromise: Promise<void> = Promise.resolve();

  constructor(private readonly transport: DshPcmTransport, private readonly requestId: () => string, private readonly handlers: Handlers) {}

  async start(): Promise<void> {
    this.startPromise = new Promise<void>((resolve, reject) => {
      this.startResolve = resolve;
      this.startReject = reject;
    });
    void this.startPromise.catch(() => undefined);
    try {
      await setAudioModeAsync(PLAYBACK_AUDIO_MODE);
      const started = await this.transport.start(this.controller.signal);
      this.playbackId = started.playbackId;
      if (this.stopped) {
        void this.transport.stop(started.playbackId).catch(() => undefined);
        await this.startPromise;
      }
      if (started.sampleRate < 8_000 || started.sampleRate > 48_000) throw new Error('桌面返回了不支持的音频采样率。');
      this.sampleRate = started.sampleRate;
      this.chunker = new PcmStreamChunker(this.sampleRate * 2);
      this.bufferedWavFiles = dshPlaybackBufferFiles(started.dispatchBelowMs);
      if (this.stopped) await this.startPromise;
      void this.pull();
      await this.startPromise;
    } catch (cause) {
      const error = cause instanceof Error ? cause : new Error('DSH 语音初始化失败。');
      await this.stop();
      throw error;
    }
  }

  pause(): void {
    if (!this.playlist || this.paused || this.stopped || this.failed) return;
    this.playlist.pause();
    this.paused = true;
  }

  resume(): void {
    if (!this.playlist || !this.paused || this.stopped || this.failed) return;
    this.paused = false;
    if (this.waitingAfter === null) this.playlist.play();
    else this.continuePlayback();
    void this.pull();
  }

  async stop(): Promise<void> {
    if (this.stopped) return;
    this.stopped = true;
    const playlist = this.playlist;
    this.playlist = null;
    // On iOS destroy() unregisters the playlist but can leave AVQueuePlayer audible until GC.
    playlist?.pause();
    this.controller.abort();
    const playbackId = this.playbackId;
    this.playbackId = null;
    if (playbackId) void this.transport.stop(playbackId).catch(() => undefined);
    if (!this.startSettled) this.rejectStart(new Error('播放已停止。'));
    if (playlist) {
      playlist.clearLockScreenControls();
      playlist.clear();
      playlist.destroy();
    }
    for (const uri of this.files.values()) this.deleteFile(uri);
    this.files.clear();
  }

  private canPull(): boolean {
    return !this.paused && !this.stopped && !this.failed && !this.inputFinished && this.files.size < this.bufferedWavFiles;
  }

  private async pull(): Promise<void> {
    if (this.pulling || !this.canPull()) return;
    this.pulling = true;
    try {
      while (this.canPull()) {
        const playbackId = this.playbackId;
        if (!playbackId) throw new Error('DSH 播放会话尚未建立。');
        const result = await this.transport.next(playbackId, this.requestId(), this.controller.signal);
        for (const frame of result.frames) this.enqueueAudio(toByteArray(frame));
        if (result.done) await this.finishInput();
        await this.writeQueue;
      }
    } catch (cause) {
      this.fail(cause instanceof Error ? cause : new Error('DSH 音频流读取失败。'));
    } finally {
      this.pulling = false;
      if (this.canPull()) {
        // A track transition may have requested pull() while another pull was draining.
        void this.pull();
      }
    }
  }

  private enqueueAudio(pcm: Uint8Array): void {
    if (this.stopped || this.failed || this.inputFinished || pcm.byteLength === 0) return;
    this.audioBytes += pcm.byteLength;
    if (this.audioBytes > MAX_AUDIO_BYTES) throw new Error('朗读音频超过 64 MiB 安全上限。');
    for (const chunk of this.chunker.push(pcm)) {
      this.enqueueChunk(chunk);
    }
  }

  private enqueueChunk(chunk: Uint8Array): void {
    this.writeQueue = this.writeQueue.then(() => this.writeWavChunk(chunk));
    void this.writeQueue.catch((cause) => this.fail(cause instanceof Error ? cause : new Error('PCM 缓冲写入失败。')));
  }

  private async writeWavChunk(chunk: Uint8Array): Promise<void> {
    if (this.stopped || this.failed) return;
    const file = new File(Paths.cache, `dsh-native-pcm-${Date.now()}-${++this.fileSequence}.wav`);
    try {
      await file.write(wrapPcmInWav(chunk, this.sampleRate));
      if (this.stopped || this.failed) {
        if (file.exists) file.delete();
        return;
      }
      this.enqueueFile(file.uri);
    } catch (cause) {
      if (file.exists) file.delete();
      throw cause;
    }
  }

  private enqueueFile(uri: string): void {
    if (this.stopped || this.failed) return;
    const existing = this.playlist;
    if (!existing) {
      this.startPlaylist(uri);
      return;
    }
    const index = this.queuedCount++;
    this.files.set(index, uri);
    existing.add({ uri });
    this.continuePlayback();
  }

  private startPlaylist(uri: string): void {
    if (this.stopped || this.failed) return;
    const playlist = createAudioPlaylist({ sources: [{ uri }], loop: 'none', updateInterval: 250 });
    this.playlist = playlist;
    this.files.set(0, uri);
    this.queuedCount = 1;
    playlist.addListener('trackChanged', ({ previousIndex }) => {
      if (this.playlist !== playlist) return;
      this.deleteTrackedFile(previousIndex);
      void this.pull();
    });
    playlist.addListener('playlistStatusUpdate', (status) => {
      if (this.playlist !== playlist || this.stopped || this.failed) return;
      const error = (status as typeof status & { error?: unknown }).error;
      if (error) {
        this.fail(new Error(typeof error === 'string' ? error : '原生播放队列失败。'));
        return;
      }
      if (status.didJustFinish) {
        this.waitingAfter = status.currentIndex;
        this.continuePlayback();
        void this.pull();
        return;
      }
      if (status.playing && !this.started) {
        this.started = true;
        this.resolveStart();
        this.handlers.onPlaying();
      }
    });
    playlist.setActiveForLockScreen(true, { title: 'DSH Connect 回复朗读', artist: 'DSH Connect' }, {
      showNextTrack: false, showPreviousTrack: false, showSeekBackward: false, showSeekForward: false,
    });
    playlist.play();
    // Some platforms start before the first status callback is delivered.
    this.started = true;
    this.resolveStart();
    this.handlers.onPlaying();
  }

  private async finishInput(): Promise<void> {
    if (this.stopped || this.failed || this.inputFinished) return;
    this.inputFinished = true;
    this.finalizingInput = true;
    const tail = this.chunker.flush();
    if (tail) this.enqueueChunk(tail);
    await this.writeQueue;
    this.finalizingInput = false;
    if (this.stopped || this.failed) return;
    if (this.audioBytes === 0) throw new Error('DSH 未返回可播放的音频。');
    this.continuePlayback();
  }

  private continuePlayback(): void {
    const finished = this.waitingAfter;
    const playlist = this.playlist;
    if (finished === null || !playlist || this.paused) return;
    if (finished + 1 < this.queuedCount) {
      this.waitingAfter = null;
      // AVQueuePlayer may have selected the newly appended item after running dry.
      if (playlist.currentIndex === finished) playlist.next();
      playlist.play();
    } else if (this.inputFinished && !this.finalizingInput) {
      this.waitingAfter = null;
      void this.stop().then(() => this.handlers.onFinished());
    }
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

  private deleteTrackedFile(index: number): void {
    const uri = this.files.get(index);
    if (!uri) return;
    this.files.delete(index);
    this.deleteFile(uri);
  }

  private deleteFile(uri: string | null): void {
    if (!uri) return;
    const file = new File(uri);
    if (file.exists) file.delete();
  }
}

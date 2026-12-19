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

/** Start/stop-only, pull-backpressured PCM playback for DSH Host read-aloud. */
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
  private waitingForNext = false;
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

  async stop(): Promise<void> {
    if (this.stopped) return;
    this.stopped = true;
    this.controller.abort();
    const playbackId = this.playbackId;
    this.playbackId = null;
    if (playbackId) void this.transport.stop(playbackId).catch(() => undefined);
    if (!this.startSettled) this.rejectStart(new Error('播放已停止。'));
    const playlist = this.playlist;
    this.playlist = null;
    if (playlist) {
      playlist.clearLockScreenControls();
      playlist.destroy();
    }
    for (const uri of this.files.values()) this.deleteFile(uri);
    this.files.clear();
  }

  private async pull(): Promise<void> {
    if (this.pulling || this.stopped || this.failed || this.inputFinished) return;
    this.pulling = true;
    try {
      while (!this.stopped && !this.failed && !this.inputFinished && this.files.size < this.bufferedWavFiles) {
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
      if (!this.stopped && !this.failed && this.files.size < this.bufferedWavFiles && !this.inputFinished) {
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
    if (this.waitingForNext) {
      existing.next();
      existing.play();
      this.waitingForNext = false;
    }
  }

  private startPlaylist(uri: string): void {
    if (this.stopped || this.failed) return;
    const playlist = createAudioPlaylist({ sources: [{ uri }], loop: 'none', updateInterval: 250 });
    this.playlist = playlist;
    this.files.set(0, uri);
    this.queuedCount = 1;
    playlist.addListener('trackChanged', ({ previousIndex }) => {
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
        if (this.inputFinished && !this.finalizingInput && status.currentIndex >= this.queuedCount - 1) {
          void this.stop().then(() => this.handlers.onFinished());
        } else {
          this.waitingForNext = true;
          void this.pull();
        }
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
    this.continueFinalPlayback();
  }

  private continueFinalPlayback(): void {
    if (!this.waitingForNext) return;
    const playlist = this.playlist;
    if (!playlist) return;
    if (playlist.currentIndex + 1 < this.queuedCount) {
      playlist.next();
      playlist.play();
      this.waitingForNext = false;
    } else if (playlist.currentIndex >= this.queuedCount - 1) {
      this.waitingForNext = false;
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

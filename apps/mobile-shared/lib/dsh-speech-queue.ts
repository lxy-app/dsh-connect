import type { MobileSpeechTarget } from '../types/mobile';

/** Minimal player surface needed to chain Host-native DSH playbacks sequentially. */
export interface SequentialDshPlayer {
  start(): Promise<void>;
  pause(): void | Promise<void>;
  resume(): void | Promise<void>;
  stop(): Promise<void>;
}

export interface SequentialDshPlayerHandlers {
  onPlaying(): void;
  onFinished(): void;
  onError(cause: Error): void;
}

export interface DshSpeechQueueHooks<TPlayer extends SequentialDshPlayer> {
  /** False once the owning playback generation has been cancelled or superseded. */
  isCurrent(): boolean;
  /** Per-message errors (empty speech / message gone) that skip that segment instead of aborting the turn. */
  isSkippableError?(cause: unknown): boolean;
  getActivePlayer(): TPlayer | null;
  setActivePlayer(player: TPlayer | null): void;
  isPaused(): boolean;
  /** Current status transition to playing (shell also applies playback audio mode). */
  onSegmentPlaying(): void;
  /** Whole queue finished normally: clear playback state. */
  onAllFinished(): void;
  /** Fatal player/start error: clean up players/state for this generation. */
  onFatalCleanup(): void;
  /** Async failure after the initial start promise resolved (shell surfaces Alert). */
  onAsyncError(cause: Error): void;
  createPlayer(target: MobileSpeechTarget, handlers: SequentialDshPlayerHandlers): TPlayer;
}

/**
 * Plays multiple persistent Host replies in order through DSH native read-aloud.
 *
 * DSH's `readAloud` Remote plans one `messageId` at a time. Starting one player
 * per message and advancing from `onFinished` (never from `start()`, which
 * resolves when audio begins) keeps audio sequential without overlapping
 * playlists, and needs no protocol change. Pause/resume/stop from the host
 * screen keep operating on `getActivePlayer()`.
 */
export class DshSpeechQueue<TPlayer extends SequentialDshPlayer> {
  private index = 0;
  private cancelled = false;

  constructor(
    private readonly targets: readonly MobileSpeechTarget[],
    private readonly hooks: DshSpeechQueueHooks<TPlayer>,
  ) {}

  /** Resolves once the first message's audio starts playing (or immediately on early cancel). */
  async start(): Promise<void> {
    if (this.targets.length === 0) {
      if (this.hooks.isCurrent()) this.hooks.onAllFinished();
      return;
    }
    await this.launchCurrent(true);
  }

  cancel(): void {
    this.cancelled = true;
  }

  private active(): boolean {
    return !this.cancelled && this.hooks.isCurrent();
  }

  private async launchCurrent(initial: boolean): Promise<void> {
    if (!this.active()) return;
    const target = this.targets[this.index];
    if (!target) {
      this.hooks.onAllFinished();
      return;
    }
    let settledLocally = false;
    let player: TPlayer | null = null;

    const advanceToNext = (): void => {
      if (this.index >= this.targets.length - 1) {
        this.cancelled = true;
        this.hooks.onAllFinished();
        return;
      }
      this.index += 1;
      void this.launchCurrent(false).catch((cause: unknown) => {
        if (!this.cancelled) {
          this.cancelled = true;
          this.hooks.onFatalCleanup();
          this.hooks.onAsyncError(cause instanceof Error ? cause : new Error('DSH 语音播放失败。'));
        }
      });
    };

    const trySkip = (cause: unknown): boolean => {
      if (settledLocally || !this.active() || !this.hooks.isSkippableError?.(cause)) return false;
      if (this.hooks.getActivePlayer() !== player) return false;
      settledLocally = true;
      this.hooks.setActivePlayer(null);
      advanceToNext();
      return true;
    };

    player = this.hooks.createPlayer(target, {
      onPlaying: () => {
        if (!this.active() || settledLocally || this.hooks.getActivePlayer() !== player) return;
        if (this.hooks.isPaused()) {
          // User paused during the transition between two messages.
          void player?.pause();
          return;
        }
        this.hooks.onSegmentPlaying();
      },
      onFinished: () => {
        if (settledLocally) return;
        settledLocally = true;
        if (!this.active() || this.hooks.getActivePlayer() !== player) return;
        this.hooks.setActivePlayer(null);
        advanceToNext();
      },
      onError: (cause: Error) => {
        if (trySkip(cause)) return;
        if (settledLocally || !this.active() || this.hooks.getActivePlayer() !== player) return;
        settledLocally = true;
        this.cancelled = true;
        this.hooks.setActivePlayer(null);
        this.hooks.onFatalCleanup();
        this.hooks.onAsyncError(cause);
      },
    });

    this.hooks.setActivePlayer(player);
    try {
      await player.start();
    } catch (cause) {
      if (trySkip(cause)) return;
      if (settledLocally || !this.active()) return;
      settledLocally = true;
      this.cancelled = true;
      if (this.hooks.getActivePlayer() === player) this.hooks.setActivePlayer(null);
      this.hooks.onFatalCleanup();
      const error = cause instanceof Error ? cause : new Error('DSH 语音初始化失败。');
      if (initial) throw error;
      this.hooks.onAsyncError(error);
    }
  }
}

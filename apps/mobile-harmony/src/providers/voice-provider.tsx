import { createAudioPlayer, setAudioModeAsync, type AudioMode, type AudioPlayer } from 'expo-audio';
import type { File } from 'expo-file-system';
import * as Speech from 'expo-speech';
import * as SecureStore from 'expo-secure-store';
import { createContext, useCallback, useContext, useEffect, useRef, useState, type ReactNode } from 'react';
import { Alert, Platform } from 'react-native';

import { activateAudioLockScreen, audioStatusError, clearAudioLockScreen } from '@/lib/audio-compat';
import { PAUSED_AUDIO_MODE, PLAYBACK_AUDIO_MODE } from '@/lib/audio-session';
import { speechSegmentsForPlatform } from '@/lib/speech-segments';
import { DshSpeechQueue } from '@shared/lib/dsh-speech-queue';
import { HarmonyStreamPlayer } from '@/lib/harmony-stream-player';
import type { VolcAsrProtocol } from '@/lib/volc-asr';
import { VolcPcmPlayer } from '@/lib/volc-pcm-player';
import {
  activateVolcTtsCacheScope,
  invalidateVolcTtsSegment,
  releaseVolcTtsCacheScope,
  resolveVolcTtsSegment,
} from '@/lib/volc-tts-cache';
import {
  VOLC_TTS_DEFAULT_ENDPOINT,
  VOLC_TTS_RESOURCE_ID,
} from '@/lib/volc-tts';
import {
  normalizeVolcTtsVoice,
  VOLC_TTS_DEFAULT_VOICE,
  type VolcTtsVoiceId,
} from '@/lib/volc-tts-voices';
import { shouldUseHarmonyPcm, shouldUseStreamingPcm, systemSpeechCanPause, voicePlaybackStatusFromAudio, type VoicePlayback, type VoicePlaybackStatus } from '@/lib/voice-playback';
import type { MobileSpeechTarget } from '@shared/types/mobile';
import { useMobileSession } from '@/providers/mobile-session-provider';
import { DshPcmPlayer } from '@/lib/dsh-pcm-player';
import { createRequestId, nextMobileSpeechPlayback, startMobileSpeechPlayback, stopMobileSpeechPlayback } from '@/lib/mobile-api';

export type { VoicePlayback, VoicePlaybackStatus } from '@/lib/voice-playback';

export type VoiceServiceProvider = 'system' | 'volcengine' | 'dsh';
export type VoiceSettings = {
  enabled: boolean;
  language: 'zh-CN' | 'en-US';
  asrProvider: VoiceServiceProvider;
  asrProtocol: VolcAsrProtocol;
  ttsProvider: VoiceServiceProvider;
  endpoint: string;
  apiKey: string;
  asrModel: string;
  model: string;
  voice: VolcTtsVoiceId;
  rate: number;
  autoPlay: boolean;
};

const STORAGE_KEY = 'dsh-connect.voice-settings.v1';
const DEFAULT_SETTINGS: VoiceSettings = {
  enabled: true,
  language: 'zh-CN',
  asrProvider: 'volcengine',
  asrProtocol: 'ws-bidirectional',
  ttsProvider: 'volcengine',
  endpoint: VOLC_TTS_DEFAULT_ENDPOINT,
  apiKey: '',
  asrModel: 'volc.seedasr.sauc.duration',
  model: VOLC_TTS_RESOURCE_ID,
  voice: VOLC_TTS_DEFAULT_VOICE,
  rate: 1,
  autoPlay: false,
};

export type SpeakOptions = {
  /** Settings snapshot to speak with; defaults to the saved settings. */
  overrides?: VoiceSettings;
  /** Caller key (for example a message id) used to report playback state. */
  key?: string;
  target?: MobileSpeechTarget;
  /** Ordered persistent assistant replies for DSH Host-native multi-message playback. */
  targets?: readonly MobileSpeechTarget[];
};

type VoiceContextValue = {
  settings: VoiceSettings;
  hydrated: boolean;
  updateSettings: (patch: Partial<VoiceSettings>) => Promise<void>;
  speak: (text: string, options?: SpeakOptions) => Promise<void>;
  pauseSpeaking: (options?: { forRecording?: boolean }) => Promise<void>;
  resumeSpeaking: () => Promise<void>;
  restorePlaybackAudioMode: () => Promise<void>;
  stopSpeaking: () => Promise<void>;
  playback: VoicePlayback | null;
};

const VoiceContext = createContext<VoiceContextValue | null>(null);

function provider(value: unknown, fallback: VoiceServiceProvider): VoiceServiceProvider {
  return value === 'system' || value === 'volcengine' || value === 'dsh' ? value : fallback;
}

function restoreSettings(stored: string): VoiceSettings {
  try {
    const parsed = JSON.parse(stored) as Partial<VoiceSettings> & { provider?: string };
    const legacyProvider = provider(parsed.provider, 'system');
    return {
      ...DEFAULT_SETTINGS,
      ...parsed,
      language: parsed.language === 'en-US' ? 'en-US' : 'zh-CN',
      asrProvider: provider(parsed.asrProvider, legacyProvider),
      asrProtocol: parsed.asrProtocol === 'ws-unidirectional' ? 'ws-unidirectional' : 'ws-bidirectional',
      ttsProvider: provider(parsed.ttsProvider, legacyProvider),
      endpoint: typeof parsed.endpoint === 'string' && parsed.endpoint.trim()
        ? parsed.endpoint
        : DEFAULT_SETTINGS.endpoint,
      asrModel: DEFAULT_SETTINGS.asrModel,
      model: DEFAULT_SETTINGS.model,
      voice: normalizeVolcTtsVoice(parsed.voice),
    };
  } catch {
    return DEFAULT_SETTINGS;
  }
}

export function VoiceProvider({ children }: { children: ReactNode }) {
  const { authorized, session } = useMobileSession();
  const [settings, setSettings] = useState(DEFAULT_SETTINGS);
  const [hydrated, setHydrated] = useState(false);
  const [playback, setPlayback] = useState<VoicePlayback | null>(null);
  const playbackRef = useRef<VoicePlayback | null>(null);
  const playerRef = useRef<AudioPlayer | null>(null);
  const pcmPlayerRef = useRef<VolcPcmPlayer | null>(null);
  const harmonyPlayerRef = useRef<HarmonyStreamPlayer | null>(null);
  const dshPlayerRef = useRef<DshPcmPlayer | null>(null);
  const dshQueueRef = useRef<DshSpeechQueue<DshPcmPlayer> | null>(null);
  const synthesisControllerRef = useRef<AbortController | null>(null);
  const cacheScopeOwnerRef = useRef<number | null>(null);
  const playbackGeneration = useRef(0);
  const iosAudioReleaseUntilRef = useRef(0);
  const audioModeQueueRef = useRef<Promise<void>>(Promise.resolve());

  const markPlayback = useCallback((next: VoicePlayback | null) => {
    playbackRef.current = next;
    setPlayback(next);
  }, []);

  const changePlaybackStatus = useCallback((generation: number, status: VoicePlaybackStatus) => {
    if (generation !== playbackGeneration.current) return;
    const current = playbackRef.current;
    if (current) markPlayback({ ...current, status });
  }, [markPlayback]);

  const releasePlayback = useCallback(() => {
    synthesisControllerRef.current?.abort();
    synthesisControllerRef.current = null;
    const player = playerRef.current;
    playerRef.current = null;
    if (player) {
      if (Platform.OS === 'ios') iosAudioReleaseUntilRef.current = Date.now() + 150;
      clearAudioLockScreen(player);
      player.remove();
    }
    const pcmPlayer = pcmPlayerRef.current;
    pcmPlayerRef.current = null;
    if (pcmPlayer) {
      if (Platform.OS === 'ios') iosAudioReleaseUntilRef.current = Date.now() + 150;
      void pcmPlayer.stop().catch(() => undefined);
    }
    const harmonyPlayer = harmonyPlayerRef.current;
    harmonyPlayerRef.current = null;
    if (harmonyPlayer) void harmonyPlayer.stop().catch(() => undefined);
    dshQueueRef.current?.cancel();
    dshQueueRef.current = null;
    const dshPlayer = dshPlayerRef.current;
    dshPlayerRef.current = null;
    if (dshPlayer) void dshPlayer.stop().catch(() => undefined);
    releaseVolcTtsCacheScope(cacheScopeOwnerRef.current);
    cacheScopeOwnerRef.current = null;
  }, []);

  const applyAudioMode = useCallback((mode: Partial<AudioMode>) => {
    const next = audioModeQueueRef.current
      .catch(() => undefined)
      .then(() => setAudioModeAsync(mode));
    audioModeQueueRef.current = next;
    return next;
  }, []);

  const restorePlaybackAudioMode = useCallback(() => {
    return applyAudioMode(playbackRef.current?.status === 'paused' ? PAUSED_AUDIO_MODE : PLAYBACK_AUDIO_MODE);
  }, [applyAudioMode]);

  const waitForRecordingAudioSession = useCallback(async () => {
    // A lock-screen pause can enqueue PAUSED immediately before hold-to-talk.
    // Drain every mode write queued before ASR so RECORDING cannot be overwritten.
    for (;;) {
      const pending = audioModeQueueRef.current;
      await pending.catch(() => undefined);
      if (pending === audioModeQueueRef.current) break;
    }
    // expo-audio SDK 58 releases a removed iOS player after 100 ms. AudioStream
    // is not in that module's registry, so do not let the old release task land
    // after ASR has activated the shared AVAudioSession.
    const remaining = iosAudioReleaseUntilRef.current - Date.now();
    if (remaining > 0) await new Promise<void>((resolve) => setTimeout(resolve, remaining));
  }, []);

  useEffect(() => {
    let active = true;
    void SecureStore.getItemAsync(STORAGE_KEY).then((stored) => {
      if (!active) return;
      if (stored) setSettings(restoreSettings(stored));
      setHydrated(true);
    }).catch(() => {
      if (active) setHydrated(true);
    });
    return () => {
      active = false;
      playbackGeneration.current += 1;
      releasePlayback();
      void Speech.stop();
    };
  }, [releasePlayback]);

  const updateSettings = useCallback(async (patch: Partial<VoiceSettings>) => {
    const next = { ...settings, ...patch };
    setSettings(next);
    // API keys stay in Keychain / Keystore and are never added to logs or route params.
    await SecureStore.setItemAsync(STORAGE_KEY, JSON.stringify(next));
  }, [settings]);

  const stopSpeaking = useCallback(async () => {
    playbackGeneration.current += 1;
    markPlayback(null);
    releasePlayback();
    await Speech.stop();
  }, [markPlayback, releasePlayback]);

  useEffect(() => {
    if (!session && playbackRef.current?.provider === 'dsh') void stopSpeaking();
  }, [session, stopSpeaking]);

  const pauseSpeaking = useCallback(async (options?: { forRecording?: boolean }) => {
    const current = playbackRef.current;
    // Recording takes over the audio session. A manual pause keeps the DSH queue intact.
    if (current?.status === 'preparing' || (current?.provider === 'dsh' && options?.forRecording)) {
      await stopSpeaking();
      if (options?.forRecording) await waitForRecordingAudioSession();
      return;
    }
    if (!current || current.status === 'paused') {
      if (options?.forRecording) await waitForRecordingAudioSession();
      return;
    }
    const generation = playbackGeneration.current;
    if (current.provider === 'dsh') {
      const player = dshPlayerRef.current;
      if (!player) return;
      await player.pause();
      if (generation !== playbackGeneration.current || playbackRef.current !== current) return;
      changePlaybackStatus(generation, 'paused');
      await applyAudioMode(PAUSED_AUDIO_MODE);
    } else if (current.provider === 'system') {
      // expo-speech has no pause/resume implementation on Android or HarmonyOS.
      if (!systemSpeechCanPause(Platform.OS)) {
        await stopSpeaking();
        if (options?.forRecording) await waitForRecordingAudioSession();
        return;
      }
      await Speech.pause();
      changePlaybackStatus(generation, 'paused');
    } else {
      const pcmPlayer = pcmPlayerRef.current;
      const harmonyPlayer = harmonyPlayerRef.current;
      playerRef.current?.pause();
      // Publish paused before awaiting native work so a lock-screen resume sees
      // the real transition and cannot be overwritten when this promise returns.
      changePlaybackStatus(generation, 'paused');
      if (pcmPlayer) await pcmPlayer.pause();
      if (harmonyPlayer) await harmonyPlayer.pause();
      // keepAudioSessionActive covers segment gaps. Mixing while intentionally
      // paused releases Android's exclusive focus and lets iOS apps share audio,
      // without disabling the native lock-screen resume path.
      await applyAudioMode(PAUSED_AUDIO_MODE);
    }
    if (options?.forRecording) await waitForRecordingAudioSession();
  }, [applyAudioMode, changePlaybackStatus, stopSpeaking, waitForRecordingAudioSession]);

  const resumeSpeaking = useCallback(async () => {
    const current = playbackRef.current;
    if (!current || current.status !== 'paused') return;
    const generation = playbackGeneration.current;
    const player = playerRef.current;
    const pcmPlayer = pcmPlayerRef.current;
    const harmonyPlayer = harmonyPlayerRef.current;
    await applyAudioMode(PLAYBACK_AUDIO_MODE);
    if (generation !== playbackGeneration.current || playbackRef.current !== current) return;
    if (current.provider === 'dsh') {
      const dshPlayer = dshPlayerRef.current;
      if (!dshPlayer) return;
      await dshPlayer.resume();
    } else if (current.provider === 'system') {
      if (!systemSpeechCanPause(Platform.OS)) {
        await stopSpeaking();
        return;
      }
      await Speech.resume();
    } else {
      if (pcmPlayer) {
        await pcmPlayer.resume();
      } else if (harmonyPlayer) {
        await harmonyPlayer.resume();
      } else {
        if (!player) {
          await stopSpeaking();
          return;
        }
        player.play();
      }
    }
    changePlaybackStatus(generation, 'playing');
  }, [applyAudioMode, changePlaybackStatus, stopSpeaking]);

  const speak = useCallback(async (text: string, options?: SpeakOptions) => {
    const config = options?.overrides ?? settings;
    const key = options?.key ?? null;
    const content = text.trim();
    if (!content) return;
    const dshTargets: MobileSpeechTarget[] = [];
    const seenDshTargets = new Set<string>();
    for (const candidate of options?.targets ?? (options?.target ? [options.target] : [])) {
      if (!candidate.messageId || seenDshTargets.has(candidate.messageId)) continue;
      seenDshTargets.add(candidate.messageId);
      dshTargets.push(candidate);
    }
    if (config.ttsProvider === 'dsh' && dshTargets.length === 0) {
      throw new Error('DSH 原生朗读需要一条已完成并持久化的回复。');
    }
    // Automatic playback and a manual tap can race; never queue the same item twice.
    if (key !== null && playbackRef.current?.key === key) return;

    const generation = ++playbackGeneration.current;
    releasePlayback();
    void Speech.stop();
    markPlayback({
      key,
      status: 'preparing',
      provider: config.ttsProvider,
      canPause: config.ttsProvider !== 'system' || systemSpeechCanPause(Platform.OS),
    });
    const settle = () => {
      if (generation === playbackGeneration.current) markPlayback(null);
    };

    if (config.ttsProvider === 'system') {
      try {
        await applyAudioMode(PLAYBACK_AUDIO_MODE);
        if (generation !== playbackGeneration.current) return;
        Speech.speak(content, {
          language: config.language,
          rate: config.rate,
          onStart: () => changePlaybackStatus(generation, 'playing'),
          onPause: () => changePlaybackStatus(generation, 'paused'),
          onResume: () => changePlaybackStatus(generation, 'playing'),
          onDone: settle,
          onStopped: settle,
          onError: settle,
        });
      } catch (cause) {
        settle();
        throw cause;
      }
      return;
    }

    if (config.ttsProvider === 'dsh') {
      const queue = new DshSpeechQueue<DshPcmPlayer>(dshTargets, {
        isCurrent: () => generation === playbackGeneration.current,
        isSkippableError: (cause) => {
          if (typeof cause !== 'object' || cause === null || !('code' in cause)) return false;
          const code = (cause as { code?: unknown }).code;
          return code === 'speech_empty' || code === 'speech_message_not_found';
        },
        getActivePlayer: () => dshPlayerRef.current,
        setActivePlayer: (player) => {
          dshPlayerRef.current = player;
        },
        isPaused: () => playbackRef.current?.status === 'paused',
        onSegmentPlaying: () => {
          changePlaybackStatus(generation, 'playing');
        },
        onAllFinished: () => {
          dshQueueRef.current = null;
          releasePlayback();
          settle();
        },
        onFatalCleanup: () => {
          dshQueueRef.current = null;
          releasePlayback();
          settle();
        },
        onAsyncError: (cause) => {
          Alert.alert('语音播报失败', cause.message);
        },
        createPlayer: (target, handlers) => {
          const startRequestId = createRequestId('tts_start');
          const transport = {
            start: (signal: AbortSignal) => authorized((serverUrl, token) => startMobileSpeechPlayback(serverUrl, token, {
              ...target, requestId: startRequestId,
            }, signal)),
            next: (playbackId: string, requestId: string, signal: AbortSignal) => authorized((serverUrl, token) => nextMobileSpeechPlayback(serverUrl, token, {
              deviceId: target.deviceId, workspaceId: target.workspaceId, playbackId, requestId,
            }, signal)),
            stop: (playbackId: string) => authorized((serverUrl, token) => stopMobileSpeechPlayback(serverUrl, token, {
              deviceId: target.deviceId, workspaceId: target.workspaceId, playbackId,
            })),
          };
          return new DshPcmPlayer(transport, () => createRequestId('tts_next'), () => applyAudioMode(PLAYBACK_AUDIO_MODE), handlers);
        },
      });
      dshQueueRef.current = queue;
      try {
        await queue.start();
        return;
      } catch (cause) {
        if (generation !== playbackGeneration.current) return;
        throw cause;
      }
    }

    // Unsupported playback rates keep their existing MP3 behavior rather than silently changing speed.
    if (Number.isFinite(config.rate) && config.rate >= 0.25 && config.rate <= 4
      && shouldUseHarmonyPcm(Platform.OS, HarmonyStreamPlayer.isAvailable)) {
      cacheScopeOwnerRef.current = generation;
      activateVolcTtsCacheScope(generation, [{
        text: content,
        speaker: config.voice,
        endpoint: config.endpoint,
        format: 'pcm',
      }]);
      const harmonyPlayer = new HarmonyStreamPlayer({
        apiKey: config.apiKey,
        text: content,
        speaker: config.voice,
        endpoint: config.endpoint,
      }, config.rate, () => applyAudioMode(PLAYBACK_AUDIO_MODE), {
        onPlaying: () => changePlaybackStatus(generation, 'playing'),
        onPaused: () => changePlaybackStatus(generation, 'paused'),
        onFinished: () => {
          if (generation !== playbackGeneration.current) return;
          releasePlayback();
          settle();
        },
        onError: (cause) => {
          if (generation !== playbackGeneration.current) return;
          releasePlayback();
          settle();
          Alert.alert('语音播报失败', cause.message);
        },
      });
      harmonyPlayerRef.current = harmonyPlayer;
      try {
        if (generation !== playbackGeneration.current) return;
        await harmonyPlayer.start();
        return;
      } catch (cause) {
        // Never replay full text once native audio may have started before its event reaches JS.
        if (generation !== playbackGeneration.current) return;
        harmonyPlayerRef.current = null;
        releaseVolcTtsCacheScope(cacheScopeOwnerRef.current);
        cacheScopeOwnerRef.current = null;
        if (!harmonyPlayer.canFallbackToHttp) {
          settle();
          Alert.alert('语音播报失败', cause instanceof Error ? cause.message : '流式语音播放失败，请重试。');
          return;
        }
      }
    }

    if (shouldUseStreamingPcm(Platform.OS)) {
      cacheScopeOwnerRef.current = generation;
      activateVolcTtsCacheScope(generation, [{
        text: content,
        speaker: config.voice,
        endpoint: config.endpoint,
        format: 'pcm',
      }]);
      const pcmPlayer = new VolcPcmPlayer({
        apiKey: config.apiKey,
        text: content,
        speaker: config.voice,
        endpoint: config.endpoint,
      }, config.rate, {
        onPlaying: () => {
          changePlaybackStatus(generation, 'playing');
          void applyAudioMode(PLAYBACK_AUDIO_MODE).catch(() => undefined);
        },
        onPaused: () => {
          changePlaybackStatus(generation, 'paused');
          void applyAudioMode(PAUSED_AUDIO_MODE).catch(() => undefined);
        },
        onFinished: () => {
          if (generation !== playbackGeneration.current) return;
          releasePlayback();
          settle();
        },
        onError: (cause) => {
          if (generation !== playbackGeneration.current) return;
          releasePlayback();
          settle();
          Alert.alert('语音播报失败', cause.message);
        },
      });
      pcmPlayerRef.current = pcmPlayer;
      try {
        if (generation !== playbackGeneration.current) return;
        await pcmPlayer.start();
        return;
      } catch {
        // A failure before the first PCM buffer closes the player. Fall through
        // to the phase-2 HTTP file queue without ever replaying partial audio.
        if (generation !== playbackGeneration.current) return;
        pcmPlayerRef.current = null;
      }
    }

    const controller = new AbortController();
    synthesisControllerRef.current = controller;
    const segments = speechSegmentsForPlatform(content, Platform.OS);
    const httpStartedAt = Date.now();
    cacheScopeOwnerRef.current = generation;
    activateVolcTtsCacheScope(generation, segments.map((segment) => ({
      text: segment,
      speaker: config.voice,
      endpoint: config.endpoint,
    })));
    const files = new Map<number, File>();
    const preparing = new Set<number>();
    let currentSegment = 0;
    let loadedSegment = -1;
    let waitingSegment: number | null = null;

    const resolveSegment = async (index: number) => {
      const segment = segments[index];
      if (segment === undefined) throw new Error('语音分段不存在。');
      const timeout = setTimeout(() => controller.abort(), 60_000);
      try {
        const result = await resolveVolcTtsSegment({
          apiKey: config.apiKey,
          text: segment,
          speaker: config.voice,
          endpoint: config.endpoint,
          signal: controller.signal,
        });
        return result.file;
      } finally {
        clearTimeout(timeout);
      }
    };
    const reportAsyncError = (cause: unknown) => {
      if (generation !== playbackGeneration.current) return;
      const timedOut = controller.signal.aborted;
      releasePlayback();
      settle();
      const message = timedOut
        ? '语音合成超时，请检查网络后重试。'
        : cause instanceof Error ? cause.message : '请稍后重试。';
      Alert.alert('语音播报失败', message);
    };
    async function prepareSegment(index: number): Promise<void> {
      if (index >= segments.length || files.has(index) || preparing.has(index)) return;
      if (generation !== playbackGeneration.current) return;
      preparing.add(index);
      try {
        const file = await resolveSegment(index);
        if (generation !== playbackGeneration.current) return;
        files.set(index, file);
        if (waitingSegment === index) playSegment(index);
      } catch (cause) {
        reportAsyncError(cause);
      } finally {
        preparing.delete(index);
      }
    }
    function playSegment(index: number): boolean {
      const file = files.get(index);
      const player = playerRef.current;
      if (!file || !player || generation !== playbackGeneration.current) return false;
      currentSegment = index;
      waitingSegment = null;
      if (loadedSegment !== index) {
        player.replace(file.uri);
        loadedSegment = index;
      }
      // A pause racing with a segment boundary must carry into the next segment.
      if (playbackRef.current?.status !== 'paused') {
        player.play();
        changePlaybackStatus(generation, 'playing');
      }
      void prepareSegment(index + 1);
      return true;
    }

    try {
      const firstFile = await resolveSegment(0);
      if (generation !== playbackGeneration.current) return;
      if (__DEV__) console.info('[TTS] http_file', {
        firstFileMs: Date.now() - httpStartedAt,
        textLength: content.length,
      });
      files.set(0, firstFile);

      await applyAudioMode(PLAYBACK_AUDIO_MODE);
      if (generation !== playbackGeneration.current) return;

      // Keep iOS/Android background audio alive even when the next segment is
      // still synthesizing; releasePlayback() drops the keeper on real teardown.
      const player = createAudioPlayer(firstFile.uri, { keepAudioSessionActive: true });
      playerRef.current = player;
      loadedSegment = 0;
      player.setPlaybackRate(config.rate);
      player.addListener('playbackStatusUpdate', (status) => {
        if (generation !== playbackGeneration.current || playerRef.current !== player) return;
        const playbackError = audioStatusError(status);
        if (playbackError) {
          const invalidText = segments[loadedSegment];
          if (invalidText) {
            files.delete(loadedSegment);
            invalidateVolcTtsSegment({
              text: invalidText,
              speaker: config.voice,
              endpoint: config.endpoint,
            });
          }
          reportAsyncError(new Error(playbackError));
          return;
        }
        if (status.didJustFinish) {
          try {
            if (currentSegment >= segments.length - 1) {
              releasePlayback();
              settle();
              return;
            }
            const next = currentSegment + 1;
            if (!playSegment(next)) {
              waitingSegment = next;
              changePlaybackStatus(generation, 'preparing');
              void prepareSegment(next);
            }
          } catch (cause) {
            reportAsyncError(cause);
          }
          return;
        }
        // Lock-screen and headphone/interruption changes arrive through the same
        // status event as in-app controls, so the message icon stays truthful.
        const previousStatus = playbackRef.current?.status ?? null;
        const nextStatus = voicePlaybackStatusFromAudio(status, previousStatus);
        if (nextStatus === 'paused') void applyAudioMode(PAUSED_AUDIO_MODE).catch(() => undefined);
        if (nextStatus === 'playing' && previousStatus === 'paused') {
          void applyAudioMode(PLAYBACK_AUDIO_MODE).catch(() => undefined);
        }
        if (nextStatus) changePlaybackStatus(generation, nextStatus);
      });
      activateAudioLockScreen(player, {
        title: 'DSH Connect 回复朗读',
        artist: 'DSH Connect',
      });
      player.play();
      changePlaybackStatus(generation, 'playing');
      void prepareSegment(1);
    } catch (cause) {
      // Stop/new playback advances the generation before aborting the request.
      // A timeout keeps the same generation and must still surface an error.
      const timedOut = controller.signal.aborted;
      if (generation !== playbackGeneration.current) return;
      settle();
      releasePlayback();
      if (timedOut) throw new Error('语音合成超时，请检查网络后重试。');
      throw cause;
    }
  }, [applyAudioMode, authorized, changePlaybackStatus, markPlayback, releasePlayback, settings]);

  return (
    <VoiceContext.Provider value={{
      settings,
      hydrated,
      updateSettings,
      speak,
      pauseSpeaking,
      resumeSpeaking,
      restorePlaybackAudioMode,
      stopSpeaking,
      playback,
    }}>
      {children}
    </VoiceContext.Provider>
  );
}

export function useVoice(): VoiceContextValue {
  const context = useContext(VoiceContext);
  if (!context) throw new Error('useVoice must be used inside VoiceProvider');
  return context;
}

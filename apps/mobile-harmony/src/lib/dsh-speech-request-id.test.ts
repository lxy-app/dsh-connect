import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import type { TestContext } from 'node:test';
import { runInNewContext } from 'node:vm';
import ts from 'typescript';

import * as assistantStreamState from '@shared/lib/assistant-stream-state';
import { DshAsrUploadSession } from '@shared/lib/dsh-asr-upload';
import * as generatedExpert from '@shared/lib/generated-expert';
import { interactionBelongsToSession } from '@shared/lib/interaction-feedback';
import { KeyedPublishQueue } from '@shared/lib/keyed-publish-queue';
import { formatTime } from '@shared/lib/format';
import { resolvePendingReply } from '@shared/lib/pending-reply';
import { modelLabel } from '@shared/lib/session-model';
import * as promptAttachments from '@shared/lib/prompt-attachments';
import * as sessionSync from '@shared/lib/session-sync';
import * as sessionSyncPolicy from '@shared/lib/session-sync-policy';
import * as sessionSyncState from '@shared/lib/session-sync-state';
import * as turnGrouping from '@shared/lib/turn-grouping';
import { DshSpeechQueue } from '@shared/lib/dsh-speech-queue';
import * as turnInfoLib from '@shared/lib/turn-info';
import * as messageFullTextLib from '@shared/lib/message-full-text';
import { normalizeVolcTtsVoice, VOLC_TTS_DEFAULT_VOICE } from './volc-tts-voices';
import { VOLC_TTS_DEFAULT_ENDPOINT, VOLC_TTS_RESOURCE_ID } from './volc-tts';
import * as voicePlayback from './voice-playback';
import { SystemVoiceSessionGuard } from './system-voice-session';
import { shouldCancelVoiceGesture } from './voice-gesture';
import * as mobileApi from './mobile-api';
import type { VoiceSettings } from '../providers/voice-provider';

type ElementNode = { type: unknown; props: Record<string, unknown> };
type AuthorizedFn = <T>(operation: (serverUrl: string, token: string) => Promise<T>) => Promise<T>;

function isElementNode(value: unknown): value is ElementNode {
  return typeof value === 'object' && value !== null && 'type' in value && 'props' in value;
}

function findNode(root: unknown, predicate: (node: ElementNode) => boolean): ElementNode | undefined {
  if (Array.isArray(root)) {
    for (const child of root) {
      const found = findNode(child, predicate);
      if (found) return found;
    }
    return undefined;
  }
  if (!isElementNode(root)) return undefined;
  if (predicate(root)) return root;
  return findNode(root.props.children, predicate);
}

function createHookRuntime() {
  let slots: { value: unknown }[] = [];
  let cursor = 0;
  const reactModule = {
    useState<T>(initial: T | (() => T)): [T, (next: T | ((prev: T) => T)) => void] {
      const index = cursor++;
      if (index >= slots.length) {
        slots[index] = { value: typeof initial === 'function' ? (initial as () => T)() : initial };
      }
      const slot = slots[index] as { value: T };
      return [slot.value, (next) => {
        slot.value = typeof next === 'function' ? (next as (prev: T) => T)(slot.value) : next;
      }];
    },
    useRef<T>(initial: T): { current: T } {
      const index = cursor++;
      if (index >= slots.length) slots[index] = { value: { current: initial } };
      return (slots[index] as { value: { current: T } }).value;
    },
    useCallback<T>(fn: T): T { slots[cursor++] = { value: undefined }; return fn; },
    useMemo<T>(fn: () => T): T { slots[cursor++] = { value: undefined }; return fn(); },
    useEffect(): void { slots[cursor++] = { value: undefined }; },
    useLayoutEffect(): void { slots[cursor++] = { value: undefined }; },
    createContext<T>(defaultValue: T) { return { Provider: 'ContextProvider', defaultValue }; },
    useContext<T>(context: { defaultValue: T }): T { slots[cursor++] = { value: undefined }; return context.defaultValue; },
  };
  const render = <T>(fn: () => T): T => {
    cursor = 0;
    return fn();
  };
  return {
    reactModule,
    render,
    resetSlots() { slots = []; cursor = 0; },
  };
}

const jsxRuntime = {
  jsx: (type: unknown, props: Record<string, unknown>): ElementNode => ({ type, props }),
  jsxs: (type: unknown, props: Record<string, unknown>): ElementNode => ({ type, props }),
  Fragment: 'Fragment',
};

function loadSourceModule(relativePath: string, modules: Record<string, unknown>, reactModule: Record<string, unknown>) {
  const source = readFileSync(join(dirname(fileURLToPath(import.meta.url)), relativePath), 'utf8');
  const { outputText } = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX, target: ts.ScriptTarget.ES2022 },
  });
  const exports: Record<string, unknown> = {};
  const fallback = new Proxy({}, {
    get(_target, prop) {
      if (prop === '__esModule') return true;
      return () => null;
    },
  });
  runInNewContext(outputText, {
    exports,
    require: (id: string) => {
      if (id === 'react') return reactModule;
      if (id === 'react/jsx-runtime') return jsxRuntime;
      if (id in modules) return modules[id];
      return fallback;
    },
    console,
    Error,
    TypeError,
    Promise,
    AbortController,
    Uint8Array,
    ArrayBuffer,
    Map,
    Set,
    Date,
    Math,
    JSON,
    Object,
    Array,
    Number,
    String,
    Boolean,
    RegExp,
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    setImmediate,
  });
  return exports;
}

type SpeechStartCall = { token: string; requestId: string };

function createNetworkHarness(t: TestContext) {
  const state = {
    currentToken: 'expired-token',
    refreshes: 0,
    idPrefixes: [] as string[],
    asrStarts: [] as SpeechStartCall[],
    ttsStarts: [] as SpeechStartCall[],
    alerts: [] as unknown[][],
  };
  const authorized: AuthorizedFn = async (operation) => {
    try {
      return await operation('https://connect.example.com', state.currentToken);
    } catch (error) {
      if (!mobileApi.isUnauthorizedError(error)) throw error;
      state.currentToken = 'fresh-token';
      state.refreshes += 1;
      return await operation('https://connect.example.com', state.currentToken);
    }
  };
  const createRequestId = (prefix = 'mreq'): string => {
    state.idPrefixes.push(prefix);
    return mobileApi.createRequestId(prefix);
  };
  const mobileApiModule = { ...mobileApi, createRequestId };

  const originalFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = originalFetch; });
  globalThis.fetch = async (input, init) => {
    const url = String(input);
    const token = (new Headers(init?.headers).get('Authorization') ?? '').replace(/^Bearer /, '');
    const body = init?.body ? JSON.parse(String(init.body)) as Record<string, unknown> : {};
    if (url.endsWith('/v1/mobile/speech/asr/start')) {
      state.asrStarts.push({ token, requestId: String(body.requestId) });
    } else if (url.endsWith('/v1/mobile/speech/tts/start')) {
      state.ttsStarts.push({ token, requestId: String(body.requestId) });
    }
    if (token === 'expired-token') {
      return new Response(JSON.stringify({ error: { code: 'unauthorized', message: 'token expired' } }), {
        status: 401,
        headers: { 'Content-Type': 'application/json' },
      });
    }
    const json = (payload: unknown) => new Response(JSON.stringify(payload), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    });
    if (url.endsWith('/v1/mobile/speech/asr/start')) {
      return json({ uploadId: 'upload-1', maxChunkBytes: 16_384, maxPcmBytes: 4_194_304, maxDurationSeconds: 120 });
    }
    if (url.endsWith('/v1/mobile/speech/tts/start')) {
      return json({ playbackId: 'play-1', sampleRate: 24_000, segmentCount: 1, dispatchBelowMs: 15_000, voice: 'stella' });
    }
    if (url.includes('/v1/mobile/speech/')) return json({});
    throw new Error(`Unexpected network request in test: ${url}`);
  };

  const countPrefix = (prefix: string) => state.idPrefixes.filter((item) => item === prefix).length;
  return { state, authorized, mobileApiModule, countPrefix };
}

const tick = () => new Promise<void>((resolve) => { setImmediate(resolve); });

async function waitFor(condition: () => boolean): Promise<void> {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    if (condition()) return;
    await tick();
  }
  assert.fail('Timed out waiting for logical start to settle.');
}

function assertStartRetryIds(
  calls: SpeechStartCall[],
  prefix: 'asr_start' | 'tts_start',
  logicalStarts: number,
) {
  assert.equal(calls.length, logicalStarts * 2);
  for (let index = 0; index < logicalStarts; index += 1) {
    const expired = calls[index * 2];
    const fresh = calls[index * 2 + 1];
    assert.equal(expired?.token, 'expired-token');
    assert.equal(fresh?.token, 'fresh-token');
    assert.ok(expired?.requestId.startsWith(`${prefix}_`));
    assert.equal(fresh?.requestId, expired?.requestId, `logical start #${index + 1} must reuse requestId after 401 refresh`);
  }
  if (logicalStarts === 2) {
    assert.notEqual(calls[2]?.requestId, calls[0]?.requestId, 'distinct logical starts must use distinct requestIds');
  }
}

function createCommonVoiceMocks(network: ReturnType<typeof createNetworkHarness>) {
  const reactNative = {
    ActivityIndicator: 'ActivityIndicator',
    Alert: { alert: (...args: unknown[]) => network.state.alerts.push(args) },
    AppState: { currentState: 'active', addEventListener: () => ({ remove: () => undefined }) },
    KeyboardAvoidingView: 'KeyboardAvoidingView',
    Platform: { OS: 'ios', select: (options: Record<string, unknown>) => options.ios ?? options.default },
    Pressable: 'Pressable',
    RefreshControl: 'RefreshControl',
    ScrollView: 'ScrollView',
    StyleSheet: { create: (styles: unknown) => styles, flatten: (styles: unknown) => styles },
    Text: 'Text',
    TextInput: 'TextInput',
    View: 'View',
  };
  const speechRecognition = {
    ExpoSpeechRecognitionModule: {
      isRecognitionAvailable: () => true,
      requestPermissionsAsync: async () => ({ granted: true }),
      start: () => undefined,
      stop: () => undefined,
      abort: () => undefined,
    },
    useSpeechRecognitionEvent: () => undefined,
  };
  const mobileSession = {
    useMobileSession: () => ({
      authorized: network.authorized,
      session: { serverUrl: 'https://connect.example.com', accessToken: network.state.currentToken },
      connection: async () => ({ serverUrl: 'https://connect.example.com', accessToken: network.state.currentToken }),
      rememberSession: () => undefined,
    }),
  };
  const dshVoiceSettings = {
    enabled: true,
    language: 'zh-CN',
    asrProvider: 'dsh',
    asrProtocol: 'ws-bidirectional',
    ttsProvider: 'dsh',
    endpoint: VOLC_TTS_DEFAULT_ENDPOINT,
    apiKey: '',
    asrModel: 'volc.seedasr.sauc.duration',
    model: VOLC_TTS_RESOURCE_ID,
    voice: VOLC_TTS_DEFAULT_VOICE,
    rate: 1,
    autoPlay: false,
  } satisfies VoiceSettings;
  return { reactNative, speechRecognition, mobileSession, dshVoiceSettings };
}

function makeTrackedAudioStream(counter: { starts: number }) {
  return {
    isSupported: true,
    sampleRate: 16_000,
    channels: 1,
    start: async () => { counter.starts += 1; },
    stop: () => undefined,
  };
}

test('use-voice-transcription DSH ASR start generates one requestId per logical start across 401 refresh replay', async (t) => {
  const network = createNetworkHarness(t);
  const audioCounter = { starts: 0 };
  const audioStream = makeTrackedAudioStream(audioCounter);
  const common = createCommonVoiceMocks(network);
  const hookRuntime = createHookRuntime();
  const voiceSettings = common.dshVoiceSettings;
  const useVoiceValue = {
    settings: voiceSettings,
    hydrated: true,
    speak: async () => undefined,
    playback: null,
    pauseSpeaking: async () => undefined,
    resumeSpeaking: async () => undefined,
    stopSpeaking: async () => undefined,
    restorePlaybackAudioMode: async () => undefined,
  };
  const exports = loadSourceModule('../features/session/use-voice-transcription.ts', {
    'expo-audio': {
      requestRecordingPermissionsAsync: async () => ({ granted: true }),
      setAudioModeAsync: async () => undefined,
    },
    '@/shims/expo-audio-stream': {
      HARMONY_AUDIO_STREAM_UNAVAILABLE: 'unavailable',
      useAudioStream: () => ({ stream: audioStream }),
    },
    'expo-router': { useFocusEffect: () => undefined },
    '@/shims/expo-speech-recognition': common.speechRecognition,
    'react-native': common.reactNative,
    '@/lib/audio-session': { RECORDING_AUDIO_MODE: { allowsRecordingIOS: true } },
    '@/lib/system-voice-session': { SystemVoiceSessionGuard },
    '@/lib/volc-asr': { openVolcAsrSession: () => { throw new Error('unexpected Volc ASR'); } },
    '@/providers/voice-provider': { useVoice: () => useVoiceValue },
    '@/providers/mobile-session-provider': common.mobileSession,
    '@shared/lib/dsh-asr-upload': { DshAsrUploadSession },
    '@/lib/mobile-api': network.mobileApiModule,
  }, hookRuntime.reactModule);

  const useVoiceTranscription = exports.useVoiceTranscription as (
    onTranscript: (text: string) => void,
    scope?: { deviceId: string; workspaceId: string },
  ) => {
    startVoice: () => Promise<void>;
    cancelVoice: () => void;
  };
  const renderHook = () => hookRuntime.render(() => useVoiceTranscription(() => undefined, { deviceId: 'dev-1', workspaceId: 'ws-1' }));

  await renderHook().startVoice();
  hookRuntime.render(() => useVoiceTranscription(() => undefined, { deviceId: 'dev-1', workspaceId: 'ws-1' })).cancelVoice();

  network.state.currentToken = 'expired-token';
  await renderHook().startVoice();

  assert.deepEqual(network.state.alerts, []);
  assert.equal(audioCounter.starts, 2);
  assert.equal(network.state.refreshes, 2);
  assert.equal(network.countPrefix('asr_start'), 2);
  assertStartRetryIds(network.state.asrStarts, 'asr_start', 2);
});

function chatScreenModules(
  network: ReturnType<typeof createNetworkHarness>,
  common: ReturnType<typeof createCommonVoiceMocks>,
  audioStream: ReturnType<typeof makeTrackedAudioStream>,
  isHarmony: boolean,
) {
  const theme = new Proxy({}, { get: () => '#000000' });
  const voiceSettings = common.dshVoiceSettings;
  const params = {
    sessionId: 'sess-1',
    deviceId: 'dev-1',
    workspaceId: 'ws-1',
    scopes: JSON.stringify(['read', 'prompt', 'cancel']),
  };
  return {
    'expo-audio': {
      requestRecordingPermissionsAsync: async () => ({ granted: true }),
      setAudioModeAsync: async () => undefined,
      ...(isHarmony ? {} : { useAudioStream: () => ({ stream: audioStream }) }),
    },
    '@/shims/expo-audio-stream': { HARMONY_AUDIO_STREAM_UNAVAILABLE: 'unavailable', useAudioStream: () => ({ stream: audioStream }) },
    'expo-router': {
      useFocusEffect: () => undefined,
      useLocalSearchParams: () => params,
      useRouter: () => ({ push: () => undefined, replace: () => undefined, back: () => undefined, setParams: () => undefined }),
    },
    ...(isHarmony ? { '@/shims/expo-speech-recognition': common.speechRecognition } : { 'expo-speech-recognition': common.speechRecognition }),
    'react-native': common.reactNative,
    'react-native-safe-area-context': { useSafeAreaInsets: () => ({ top: 0, bottom: 0, left: 0, right: 0 }) },
    'expo-file-system': { File: class {} },
    '@/constants/theme': { Typography: { body: 15, caption: 12, control: 14, reading: 16, secondary: 13 } },
    '@/hooks/use-app-theme': { useAppTheme: () => theme },
    '@/hooks/use-keyboard-inset': { useKeyboardInset: () => ({ height: 0, visible: false }) },
    '@shared/hooks/use-responsive-layout': {
      useResponsiveLayout: () => ({ mode: 'compact', isExpanded: false, readingMaxWidth: 720, sheetMaxWidth: 560 }),
    },
    '@shared/hooks/use-agent-preset': { useAgentPreset: () => [{ preset: null, loaded: true }, async () => null] },
    '@shared/hooks/use-generated-experts': {
      useGeneratedExperts: () => ({ data: [], loading: false, refreshing: false, error: null, refresh: async () => undefined }),
    },
    '@/features/session/session-model-provider': {
      SessionModelProvider: 'SessionModelProvider',
      useSessionModel: () => ({
        data: null, loading: false, refreshing: false, error: null, pending: null,
        refresh: async () => undefined, selectModel: async () => undefined,
      }),
    },
    '@shared/hooks/use-message-feedback': {
      useMessageFeedback: () => ({
        state: { items: {}, status: 'ready', busyId: null },
        refresh: async () => true,
        submit: async () => true,
        remove: async () => true,
      }),
    },
    '@shared/hooks/use-session-queue': {
      useSessionQueue: () => ({ items: [], busy: false, stale: false, refresh: async () => undefined, act: async () => undefined }),
    },
    '@/features/session/use-picked-attachment-cache': {
      usePickedAttachmentCache: () => ({ own: () => true, release: () => undefined }),
    },
    '@/providers/interactions-provider': {
      useInteractions: () => ({ interactions: [], pendingCount: 0, feedback: null, busyId: null, decide: async () => undefined }),
    },
    '@/providers/mobile-session-provider': common.mobileSession,
    '@/providers/voice-provider': {
      useVoice: () => ({
        settings: voiceSettings,
        hydrated: true,
        speak: async () => undefined,
        playback: null,
        pauseSpeaking: async () => undefined,
        resumeSpeaking: async () => undefined,
        stopSpeaking: async () => undefined,
        restorePlaybackAudioMode: async () => undefined,
      }),
    },
    '@/lib/audio-session': { RECORDING_AUDIO_MODE: { allowsRecordingIOS: true } },
    '@/lib/system-voice-session': { SystemVoiceSessionGuard },
    '@/lib/volc-asr': { openVolcAsrSession: () => { throw new Error('unexpected Volc ASR'); } },
    '@/lib/attachment-picker': { pickAttachments: async () => [] },
    '@/lib/attachment-preview': { attachmentPreviewKind: () => 'file' },
    '@/lib/markdown': { markdownToPlainText: (text: string) => text, markdownToSpeechText: (text: string) => text },
    '@/lib/voice-gesture': { shouldCancelVoiceGesture },
    '@/lib/session-stream': { openSessionStream: () => ({ close: () => undefined }) },
    '@/lib/mobile-api': network.mobileApiModule,
    '@shared/lib/dsh-asr-upload': { DshAsrUploadSession },
    '@shared/lib/keyed-publish-queue': { KeyedPublishQueue },
    '@shared/lib/assistant-stream-state': assistantStreamState,
    '@shared/lib/session-sync': sessionSync,
    '@shared/lib/session-sync-policy': sessionSyncPolicy,
    '@shared/lib/session-sync-state': sessionSyncState,
    '@shared/lib/interaction-feedback': { interactionBelongsToSession },
    '@shared/lib/generated-expert': generatedExpert,
    '@shared/lib/prompt-attachments': promptAttachments,
    '@shared/lib/turn-grouping': turnGrouping,
    '@shared/lib/turn-info': turnInfoLib,
    '@shared/lib/message-full-text': messageFullTextLib,
    '@shared/lib/pending-reply': { resolvePendingReply },
    '@shared/lib/session-model': { modelLabel },
    '@shared/lib/format': { formatTime },
  } as Record<string, unknown>;
}

test('chat-screen DSH ASR start generates one requestId per logical start across 401 refresh replay', async (t) => {
  const network = createNetworkHarness(t);
  const audioCounter = { starts: 0 };
  const audioStream = makeTrackedAudioStream(audioCounter);
  const common = createCommonVoiceMocks(network);
  const hookRuntime = createHookRuntime();
  const exports = loadSourceModule('../features/session/chat-screen.tsx', chatScreenModules(network, common, audioStream, true), hookRuntime.reactModule);

  const root = hookRuntime.render(() => (exports.ChatScreen as () => unknown)());
  const contentNode = findNode(root, (node) => typeof node.type === 'function' && (node.type as { name?: string }).name === 'ChatScreenContent');
  assert.ok(contentNode, 'ChatScreenContent must be rendered by ChatScreen');
  const ContentFn = contentNode.type as () => unknown;
  hookRuntime.resetSlots();
  const renderScreen = () => hookRuntime.render(() => ContentFn());

  const startHoldToTalk = async (expectedAudioStarts: number) => {
    const switchButton = findNode(renderScreen(), (node) => node.props.accessibilityLabel === '切换为语音输入');
    assert.ok(switchButton, 'voice input switch must be visible');
    (switchButton.props.onPress as () => void)();
    const holdButton = findNode(renderScreen(), (node) => node.props.accessibilityLabel === '按住说话，松手完成，上移取消');
    assert.ok(holdButton, 'hold-to-talk target must be visible after switching to voice input');
    (holdButton.props.onResponderGrant as (event: { nativeEvent: { pageY: number } }) => void)({ nativeEvent: { pageY: 240 } });
    await waitFor(() => audioCounter.starts === expectedAudioStarts || network.state.alerts.length > 0);
    await tick();
    assert.deepEqual(network.state.alerts, []);
  };

  const cancelRecording = () => {
    const holdButton = findNode(renderScreen(), (node) => node.props.accessibilityLabel === '按住说话，松手完成，上移取消');
    assert.ok(holdButton, 'hold-to-talk target must still be visible while recording');
    (holdButton.props.onResponderTerminate as () => void)();
  };

  await startHoldToTalk(1);
  cancelRecording();
  network.state.currentToken = 'expired-token';
  await startHoldToTalk(2);

  assert.equal(audioCounter.starts, 2);
  assert.equal(network.state.refreshes, 2);
  assert.equal(network.countPrefix('asr_start'), 2);
  assertStartRetryIds(network.state.asrStarts, 'asr_start', 2);
});

test('DSH pause and resume keep the same playback and one start requestId across 401 replay', async (t) => {
  const network = createNetworkHarness(t);
  const actions: string[] = [];
  class FakeDshPcmPlayer {
    constructor(
      private readonly transport: { start(signal: AbortSignal): Promise<unknown> },
      _requestId: () => string,
      _applyPlaybackMode: () => Promise<void>,
      private readonly handlers: { onPlaying(): void },
    ) {}
    async start(): Promise<void> {
      await this.transport.start(new AbortController().signal);
      this.handlers.onPlaying();
    }
    async pause(): Promise<void> { actions.push('pause'); }
    async resume(): Promise<void> { actions.push('resume'); }
    async stop(): Promise<void> { actions.push('stop'); }
  }
  const hookRuntime = createHookRuntime();
  const common = createCommonVoiceMocks(network);
  const exports = loadSourceModule('../providers/voice-provider.tsx', {
    'expo-audio': { createAudioPlayer: () => { throw new Error('unexpected audio player'); }, setAudioModeAsync: async () => undefined },
    'expo-speech': { speak: () => undefined, stop: async () => undefined },
    'expo-secure-store': { getItemAsync: async () => null, setItemAsync: async () => undefined },
    'react-native': common.reactNative,
    '@/lib/audio-compat': { activateAudioLockScreen: () => undefined, audioStatusError: () => null, clearAudioLockScreen: () => undefined },
    '@/lib/audio-session': { PAUSED_AUDIO_MODE: {}, PLAYBACK_AUDIO_MODE: {} },
    '@/lib/speech-segments': { speechSegmentsForPlatform: (text: string) => [text] },
    '@shared/lib/dsh-speech-queue': { DshSpeechQueue },
    '@/lib/harmony-stream-player': { HarmonyStreamPlayer: class { static isAvailable = true; } },
    '@/lib/volc-pcm-player': { VolcPcmPlayer: class {} },
    '@/lib/volc-tts-cache': {
      activateVolcTtsCacheScope: () => undefined,
      invalidateVolcTtsSegment: () => undefined,
      releaseVolcTtsCacheScope: () => undefined,
      resolveVolcTtsSegment: async () => null,
    },
    '@/lib/volc-tts': { VOLC_TTS_DEFAULT_ENDPOINT, VOLC_TTS_RESOURCE_ID },
    '@/lib/volc-tts-voices': { normalizeVolcTtsVoice, VOLC_TTS_DEFAULT_VOICE },
    '@/lib/voice-playback': voicePlayback,
    '@/providers/mobile-session-provider': common.mobileSession,
    '@/lib/dsh-pcm-player': { DshPcmPlayer: FakeDshPcmPlayer },
    '@/lib/mobile-api': network.mobileApiModule,
  }, hookRuntime.reactModule);

  const VoiceProvider = exports.VoiceProvider as (props: { children: unknown }) => ElementNode;
  const providerElement = hookRuntime.render(() => VoiceProvider({ children: null }));
  const contextValue = providerElement.props.value as {
    settings: VoiceSettings;
    pauseSpeaking: () => Promise<void>;
    resumeSpeaking: () => Promise<void>;
    speak: (text: string, options?: { key?: string; overrides?: VoiceSettings; target?: { deviceId: string; workspaceId: string; sessionId: string; messageId: string } }) => Promise<void>;
    stopSpeaking: () => Promise<void>;
  };
  const target = { deviceId: 'dev-1', workspaceId: 'ws-1', sessionId: 'sess-1', messageId: 'msg-1' };

  const readAction = () => {
    const value = hookRuntime.render(() => VoiceProvider({ children: null })).props.value as { playback: voicePlayback.VoicePlayback | null };
    return voicePlayback.voiceControlAction(value.playback, 'turn-1');
  };
  await contextValue.speak('第一条回复', { key: 'turn-1', overrides: common.dshVoiceSettings, target });
  assert.equal(readAction(), 'pause');
  await contextValue.pauseSpeaking();
  assert.equal(readAction(), 'resume');
  assert.deepEqual(actions, ['pause']);
  await contextValue.resumeSpeaking();
  assert.equal(readAction(), 'pause');
  assert.deepEqual(actions, ['pause', 'resume']);
  await contextValue.stopSpeaking();
  assert.equal(readAction(), 'start');
  assert.deepEqual(actions, ['pause', 'resume', 'stop']);
  network.state.currentToken = 'expired-token';
  await contextValue.speak('第二条回复', { overrides: common.dshVoiceSettings, target });
  await contextValue.stopSpeaking();

  assert.equal(network.state.refreshes, 2);
  assert.equal(network.countPrefix('tts_start'), 2);
  assertStartRetryIds(network.state.ttsStarts, 'tts_start', 2);
});

import { requestRecordingPermissionsAsync, setAudioModeAsync, useAudioStream } from 'expo-audio';
import { useFocusEffect, useLocalSearchParams, useRouter } from 'expo-router';
import { ExpoSpeechRecognitionModule, useSpeechRecognitionEvent } from 'expo-speech-recognition';
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ComponentRef } from 'react';
import {
  ActivityIndicator,
  Alert,
  AppState,
  Keyboard,
  Platform,
  Pressable,
  RefreshControl,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  View,
} from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import { File } from 'expo-file-system';

import { AttachmentDraftBar } from '@/components/attachment-draft-bar';
import { CollapsibleMessageBody } from '@shared/components/collapsible-message-body';
import { GeneratedExpertChip, GeneratedExpertSheet } from '@shared/components/generated-expert-picker';
import { UserMessageText } from '@shared/components/user-message-text';
import { SessionQueueOverlay } from '@shared/components/session-queue-overlay';
import { useSessionQueue } from '@shared/hooks/use-session-queue';
import type { QueueAction } from '@shared/lib/session-queue';
import { SessionInteractionLayer } from '@shared/components/session-interaction-layer';
import { StopExecutionButton } from '@shared/components/stop-execution-button';
import { useMessageFeedback } from '@shared/hooks/use-message-feedback';
import type { MessageFeedbackClient, MessageFeedbackDraft } from '@shared/lib/message-feedback';
import { ModelSheet } from '@/features/session/model-sheet';
import { MessageFeedbackSheet } from '@/features/session/message-feedback-sheet';
import { MoreOptionsSheet } from '@/features/session/more-options-sheet';
import { SessionModelProvider, useSessionModel } from '@/features/session/session-model-provider';
import { SessionDrawer } from '@/features/navigation/session-drawer';
import { TabBar, type HomeTab } from '@/components/tab-bar';
import { MarkdownText } from '@/components/markdown';
import { ReadAloudButton } from '@/components/read-aloud-button';
import { TurnCard } from '@/components/turn-card';
import { ChatIcon } from '@/components/chat-icon';
import { agentPresetLabel } from '@shared/components/agent-preset-badge';
import { sameSession, sessionRouteParams } from '@shared/lib/session-restore';
import { SessionHeader } from '@shared/components/session-header';
import { useAgentPreset } from '@shared/hooks/use-agent-preset';
import { useGeneratedExperts } from '@shared/hooks/use-generated-experts';
import {
  expertRejectionMessage,
  generatedExpertBodyError,
  generatedExpertPromptText,
  generatedExpertSelectionKey,
  isDefiniteGeneratedExpertError,
} from '@shared/lib/generated-expert';
import { ModelIcon } from '@shared/components/model-icon';
import { Typography } from '@/constants/theme';
import { useAppTheme } from '@/hooks/use-app-theme';
import { useKeyboardInset } from '@/hooks/use-keyboard-inset';
import { RECORDING_AUDIO_MODE } from '@/lib/audio-session';
import { mobileCache, nextMobileCacheWriteGeneration } from '@/lib/mobile-cache';
import { dedupeAndSortMobileMessages, mobileAccountScope } from '@shared/lib/mobile-cache';
import { parseMobileSessionSyncCursor, readSessionSyncLatest } from '@shared/lib/session-sync';
import { appendAssistantDelta, beginAssistantStream, endAssistantStream, initialAssistantStreamState, shouldClearAssistantStream, type AssistantStreamState } from '@shared/lib/assistant-stream-state';
import { initialSessionSyncState, recordSessionSyncFailure, recordSessionSyncSuccess } from '@shared/lib/session-sync-state';
import { sessionPollIntervalMs, shouldOpenSessionStream } from '@shared/lib/session-sync-policy';
import { isStreamStable, isTerminalStreamError, streamBackoffDelay } from '@shared/lib/stream-reconnect-policy';
import { interactionBelongsToSession } from '@shared/lib/interaction-feedback';
import { groupTurns, recentTurnMessages, runningTurnIndex, shouldShowTimeDivider, turnReplyMarkdown, turnSpeechTargets } from '@shared/lib/turn-grouping';
import { mergeTurnInfoList, turnReasonAllowsAutoPlay } from '@shared/lib/turn-info';
import { readFullMessageContent } from '@shared/lib/message-full-text';
import { KeyedPublishQueue } from '@shared/lib/keyed-publish-queue';
import {
  admitAttachment,
  attachmentIds,
  canSubmitPrompt,
  MAX_PROMPT_ATTACHMENTS,
  readyToSend,
  uploadPendingAttachments,
} from '@shared/lib/prompt-attachments';
import type { PromptAttachmentDraft } from '@shared/lib/prompt-attachments';
import { pickAttachments } from '@/lib/attachment-picker';
import { attachmentPreviewKind } from '@/lib/attachment-preview';
import type { AttachmentSource } from '@/lib/attachment-picker';
import {
  cancelMobileSession,
  createRequestId,
  describeMobileApiError,
  getMobileTranscript,
  getMobileMessageContent,
  getMobileSessionSync,
  getMobileMessageFeedback,
  putMobileMessageFeedback,
  deleteMobileMessageFeedback,
  getSessionQueue,
  updateSessionQueue,
  getSessionPreset,
  getMobileGeneratedExperts,
  MobileApiError,
  promptMobileSession,
  uploadMobileAttachment,
  startMobileSpeechAsr,
  uploadMobileSpeechAsrChunk,
  finishMobileSpeechAsr,
  cancelMobileSpeechAsr,
} from '@/lib/mobile-api';
import { DshAsrUploadSession } from '@shared/lib/dsh-asr-upload';
import { formatTime } from '@shared/lib/format';
import { markdownToPlainText, markdownToSpeechText } from '@/lib/markdown';
import { resolvePendingReply } from '@shared/lib/pending-reply';
import { modelLabel } from '@shared/lib/session-model';
import { shouldCancelVoiceGesture } from '@/lib/voice-gesture';
import { openSessionStream } from '@/lib/session-stream';
import { SystemVoiceSessionGuard } from '@/lib/system-voice-session';
import { openVolcAsrSession, type VolcAsrSession } from '@/lib/volc-asr';
import { useInteractions } from '@/providers/interactions-provider';
import { AttachmentGrid } from '@/components/attachment-grid';
import { AttachmentViewer } from '@/components/attachment-viewer';
import type { AttachmentAuth } from '@/components/attachment-grid';
import { useMobileSession } from '@/providers/mobile-session-provider';
import { useVoice } from '@/providers/voice-provider';
import type { MobileAttachment, MobileGeneratedExpert, MobileMessage, MobileMessageFeedbackRating, MobileSession, MobileTranscript, MobileTurnInfo } from '@shared/types/mobile';

const VOICE_WAVE_BARS = [6, 6, 10, 6, 14, 10, 20, 10, 14, 6, 10, 20, 14, 10, 6, 14, 20, 10, 6, 14, 10, 20, 10, 6, 6] as const;

export function ChatScreen() {
  const params = useLocalSearchParams<{ sessionId: string; deviceId: string; workspaceId: string }>();
  const sessionId = single(params.sessionId);
  const deviceId = single(params.deviceId);
  const workspaceId = single(params.workspaceId);
  const identity = `${deviceId}:${workspaceId}:${sessionId}`;
  return (
    <SessionModelProvider key={identity} deviceId={deviceId} workspaceId={workspaceId} sessionId={sessionId}>
      <ChatScreenContent />
    </SessionModelProvider>
  );
}

function ChatScreenContent() {
  const theme = useAppTheme();
  const router = useRouter();
  const insets = useSafeAreaInsets();
  const { authorized, session, connection, rememberSession, cacheGeneration } = useMobileSession();
  // Attachment images need a live bearer token in their request headers, so the
  // screen resolves one connection snapshot and refreshes it with the session.
  const [attachmentAuth, setAttachmentAuth] = useState<AttachmentAuth | null>(null);
  const { settings: voiceSettings, hydrated: voiceHydrated, speak, pauseSpeaking, stopSpeaking, restorePlaybackAudioMode } = useVoice();
  const { interactions, pendingCount, feedback, busyId, decide } = useInteractions();
  const params = useLocalSearchParams<{
    sessionId: string;
    deviceId: string;
    workspaceId: string;
    title?: string;
    deviceName?: string;
    workspaceName?: string;
    scopes?: string;
    awaitingReply?: string;
    tab?: HomeTab;
  }>();

  const sessionId = single(params.sessionId);
  const deviceId = single(params.deviceId);
  const workspaceId = single(params.workspaceId);
  const playbackScope = `${deviceId}:${workspaceId}:${sessionId}`;
  useEffect(() => () => { void stopSpeaking(); }, [playbackScope, stopSpeaking]);
  const title = single(params.title) || '会话';
  const deviceName = single(params.deviceName) || '';
  const workspaceName = single(params.workspaceName) || '';
  const scopes = useMemo(() => parseScopes(single(params.scopes)), [params.scopes]);
  useEffect(() => {
    if (!sessionId || !deviceId || !workspaceId) return;
    rememberSession({ sessionId, deviceId, workspaceId, title, deviceName, workspaceName, scopes, status: 'idle', updatedAt: new Date().toISOString() });
  }, [deviceId, deviceName, rememberSession, scopes, sessionId, title, workspaceId, workspaceName]);

  const [transcript, setTranscript] = useState<MobileTranscript | null>(null);
  const [deviceOnline, setDeviceOnline] = useState<boolean>();
  const [older, setOlder] = useState<MobileMessage[]>([]);
  const [turnInfos, setTurnInfos] = useState<readonly MobileTurnInfo[]>([]);
  const [fullTextState, setFullTextState] = useState<{ scope: string; items: Map<number, string>; errors: Set<number> }>(() => ({
    scope: playbackScope, items: new Map(), errors: new Set(),
  }));
  const [olderCursor, setOlderCursor] = useState<string | undefined>();
  const [olderHasMore, setOlderHasMore] = useState(false);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [loadingOlder, setLoadingOlder] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [syncState, setSyncState] = useState(initialSessionSyncState);
  const syncStateRef = useRef(initialSessionSyncState);
  const tabActive = !params.tab || params.tab === 'sessions';
  const [screenFocused, setScreenFocused] = useState(tabActive);
  const [appActive, setAppActive] = useState(AppState.currentState === 'active');
  const [streamConnected, setStreamConnected] = useState(false);
  const [draft, setDraft] = useState('');
  const [attachments, setAttachments] = useState<PromptAttachmentDraft[]>([]);
  const attachmentUploads = useRef(new KeyedPublishQueue<PromptAttachmentDraft>());
  const [uploadingAttachments, setUploadingAttachments] = useState(false);
  const [inputFocused, setInputFocused] = useState(false);
  const keyboard = useKeyboardInset();
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [moreOptionsOpen, setMoreOptionsOpen] = useState(false);
  const [modelSheetOpen, setModelSheetOpen] = useState(false);
  const [expertSheetOpen, setExpertSheetOpen] = useState(false);
  const [selectedExpert, setSelectedExpert] = useState<MobileGeneratedExpert | null>(null);
  const [dismissedExpertRejectionAt, setDismissedExpertRejectionAt] = useState(0);
  const [feedbackDraft, setFeedbackDraft] = useState<MessageFeedbackDraft | null>(null);
  const [feedbackDraftScope, setFeedbackDraftScope] = useState(playbackScope);
  const fetchPreset = useCallback(
    (id: string, device: string, workspace: string) => authorized((serverUrl, token) =>
      getSessionPreset(serverUrl, token, id, { deviceId: device, workspaceId: workspace }),
    ),
    [authorized],
  );
  const [presetState, refreshPreset] = useAgentPreset(sessionId, deviceId, workspaceId, fetchPreset);
  const expertTarget = deviceId && workspaceId ? `${deviceId}\u0000${workspaceId}` : null;
  const loadGeneratedExperts = useCallback(
    () => authorized((serverUrl, token) => getMobileGeneratedExperts(serverUrl, token, { deviceId, workspaceId })),
    [authorized, deviceId, workspaceId],
  );
  const {
    data: generatedExperts,
    loading: generatedExpertsLoading,
    refreshing: generatedExpertsRefreshing,
    error: generatedExpertsError,
    refresh: refreshGeneratedExperts,
  } = useGeneratedExperts({
    targetKey: expertTarget,
    load: expertTarget ? loadGeneratedExperts : null,
    describeError: describeMobileApiError,
  });
  const {
    data: modelCatalog,
    loading: modelLoading,
    refreshing: modelRefreshing,
    error: modelError,
    pending: modelPending,
    refresh: refreshModel,
    selectModel,
  } = useSessionModel();
  const [voiceMode, setVoiceMode] = useState(false);
  const [voicePreparing, setVoicePreparing] = useState(false);
  const [voiceListening, setVoiceListening] = useState(false);
  const [voiceStopping, setVoiceStopping] = useState(false);
  const [voiceCancelArmed, setVoiceCancelArmed] = useState(false);
  const [systemVoiceClosing, setSystemVoiceClosing] = useState(false);
  const [systemVoiceGuard] = useState(() => new SystemVoiceSessionGuard());
  const voiceTextRef = useRef('');
  const voiceStopRequested = useRef(false);
  const voiceStarting = useRef(false);
  const voiceTouchStartY = useRef<number | null>(null);
  const voiceCancelArmedRef = useRef(false);
  const voiceStartGeneration = useRef(0);
  const cloudSessionRef = useRef<VolcAsrSession | null>(null);
  const dshSessionRef = useRef<DshAsrUploadSession | null>(null);
  const pendingPcmRef = useRef<Uint8Array | null>(null);
  const audioStreamOwnerRef = useRef<number | null>(null);
  const audioStreamStopRef = useRef<() => void>(() => undefined);
  const voiceFinishTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const speechInitialized = useRef(false);
  const lastSpokenSeq = useRef(0);
  const promptAttempt = useRef<{ text: string; attachments: string; expert: string; requestId: string } | null>(null);
  const queueActionAttempt = useRef<{ itemId: string; action: QueueAction; requestId: string } | null>(null);
  const submittingPrompt = useRef(false);
  const [sending, setSending] = useState(false);
  const [cancellingScope, setCancellingScope] = useState<string | null>(null);
  const cancelAttempt = useRef<{ scope: string; requestId: string } | null>(null);
  const mountedRef = useRef(false);
  const [optimistic, setOptimistic] = useState<MobileMessage | null>(null);
  const [pendingReply, setPendingReply] = useState<
    { since: number; afterSeq: number; text: string; userObserved?: boolean } | null
  >(() => single(params.awaitingReply) === '1' ? { since: Date.now(), afterSeq: 0, text: '' } : null);
  const [nowTick, setNowTick] = useState(() => Date.now());
  const [assistantStream, setAssistantStream] = useState<AssistantStreamState>(initialAssistantStreamState);
  const inflight = useRef(false);
  // Set when a refresh arrives while a sync is already running; the running
  // sync drains it in its finally block so the refresh is never dropped.
  const syncRequestedRef = useRef(false);
  const cursorInitialized = useRef(false);
  const latestSeqRef = useRef(0);
  const cacheScope = session ? mobileAccountScope(session) : null;
  const transcriptRef = useRef<MobileTranscript | null>(null);
  // Cached messages older than the rendered latest window. They are paged in
  // on demand so a cold start never renders all 500 retained messages at once.
  const cachedOlderRef = useRef<MobileMessage[]>([]);
  const HISTORY_PAGE_SIZE = 30;
  const syncCursorRef = useRef<string | null>(null);
  const syncUnsupportedRef = useRef(false);
  const [cacheReadScope, setCacheReadScope] = useState<string | null>(null);
  const cacheReady = cacheScope === null || cacheReadScope === cacheScope;
  const streamText = assistantStream.text;
  const scrollRef = useRef<ComponentRef<typeof ScrollView> | null>(null);
  const stickToBottom = useRef(true);

  useEffect(() => {
    let active = true;
    if (!cacheScope) return;
    syncUnsupportedRef.current = false;
    void Promise.all([
      mobileCache.readTranscript(cacheScope, { sessionId, deviceId, workspaceId }),
      mobileCache.readSyncCursor(cacheScope, { sessionId, deviceId }),
    ]).then(([cached, syncCursor]) => {
      if (!active) return;
      syncCursorRef.current = syncCursor;
      if (!cached) return;
      const latestIds = new Set(cached.transcript.messages.map((message) => message.seq));
      transcriptRef.current = cached.transcript;
      setTranscript(cached.transcript);
      const olderCached = cached.allMessages.filter((message) => !latestIds.has(message.seq));
      // Render only the newest window; keep the rest for on-demand paging.
      cachedOlderRef.current = olderCached;
      setOlder([]);
      setOlderCursor(cached.transcript.nextCursor);
      setOlderHasMore(olderCached.length > 0 || cached.transcript.hasMore);
      latestSeqRef.current = cached.allMessages.reduce((highest, message) => Math.max(highest, message.seq), 0);
      cursorInitialized.current = true;
      setLoading(false);
    }).catch(() => undefined).finally(() => {
      if (active) setCacheReadScope(cacheScope);
    });
    return () => { active = false; };
  }, [cacheScope, deviceId, sessionId, workspaceId]);

  const resetVoice = useCallback(() => {
    voiceStarting.current = false;
    voiceTouchStartY.current = null;
    voiceCancelArmedRef.current = false;
    setVoicePreparing(false);
    setVoiceListening(false);
    setVoiceStopping(false);
    setVoiceCancelArmed(false);
    setVoiceMode(false);
    voiceTextRef.current = '';
    pendingPcmRef.current = null;
  }, []);
  const markSystemVoiceClosing = useCallback(() => {
    systemVoiceGuard.beginClosing();
    setSystemVoiceClosing(true);
  }, [systemVoiceGuard]);
  const clearVoiceFinishTimer = useCallback(() => {
    if (voiceFinishTimerRef.current !== null) clearTimeout(voiceFinishTimerRef.current);
    voiceFinishTimerRef.current = null;
  }, []);
  const stopCloudAudio = useCallback((expectedGeneration?: number) => {
    const owner = audioStreamOwnerRef.current;
    if (expectedGeneration !== undefined && owner !== null && owner !== expectedGeneration) return;
    audioStreamStopRef.current();
    if (expectedGeneration === undefined || owner === expectedGeneration) audioStreamOwnerRef.current = null;
    void restorePlaybackAudioMode().catch(() => undefined);
  }, [restorePlaybackAudioMode]);
  const finishCloudVoice = useCallback((text: string) => {
    clearVoiceFinishTimer();
    cloudSessionRef.current = null;
    dshSessionRef.current = null;
    stopCloudAudio();
    resetVoice();
    const transcript = text.trim();
    if (transcript) setDraft((current) => `${current.trim() ? `${current.trim()}\n` : ''}${transcript}`);
  }, [clearVoiceFinishTimer, resetVoice, stopCloudAudio]);
  const failCloudVoice = useCallback((cause: unknown) => {
    clearVoiceFinishTimer();
    cloudSessionRef.current?.abort();
    cloudSessionRef.current = null;
    void dshSessionRef.current?.cancel();
    dshSessionRef.current = null;
    stopCloudAudio();
    resetVoice();
    Alert.alert('语音识别未完成', cause instanceof Error ? cause.message : '请稍后重试。');
  }, [clearVoiceFinishTimer, resetVoice, stopCloudAudio]);

  const { stream: audioStream } = useAudioStream({
    sampleRate: 16_000,
    channels: 1,
    encoding: 'int16',
    onBuffer: (buffer) => {
      const dshSession = dshSessionRef.current;
      if (dshSession) {
        if (buffer.sampleRate !== 16_000 || buffer.channels !== 1) {
          failCloudVoice(new Error(`当前麦克风输出为 ${buffer.sampleRate} Hz / ${buffer.channels} 声道，无法按 16 kHz 单声道识别。`));
          return;
        }
        try {
          dshSession.push(new Uint8Array(buffer.data.slice(0)));
        } catch (cause) {
          failCloudVoice(cause);
        }
        return;
      }
      const session = cloudSessionRef.current;
      if (!session) return;
      if (buffer.sampleRate !== 16_000 || buffer.channels !== 1) {
        failCloudVoice(new Error(`当前麦克风输出为 ${buffer.sampleRate} Hz / ${buffer.channels} 声道，无法按 16 kHz 单声道识别。`));
        return;
      }
      try {
        const previous = pendingPcmRef.current;
        pendingPcmRef.current = new Uint8Array(buffer.data.slice(0));
        if (previous) session.sendAudio(previous);
      } catch (cause) {
        failCloudVoice(cause);
      }
    },
  });
  useEffect(() => {
    audioStreamStopRef.current = () => audioStream?.stop();
  }, [audioStream]);
  const voiceEventsActive = useRef(true);
  useFocusEffect(useCallback(() => {
    voiceEventsActive.current = tabActive;
    setScreenFocused(tabActive);
    return () => {
      voiceEventsActive.current = false;
      setScreenFocused(false);
    };
  }, [tabActive]));

  useSpeechRecognitionEvent('start', () => {
    if (!voiceEventsActive.current) return;
    if (voiceSettings.asrProvider !== 'system' || systemVoiceGuard.isClosing()) return;
    if (voiceStopRequested.current) {
      markSystemVoiceClosing();
      ExpoSpeechRecognitionModule.abort();
      resetVoice();
      return;
    }
    voiceStarting.current = false;
    setVoicePreparing(false);
    setVoiceListening(true);
    setVoiceStopping(false);
  });
  useSpeechRecognitionEvent('result', (event) => {
    if (!voiceEventsActive.current) return;
    if (voiceSettings.asrProvider !== 'system' || systemVoiceGuard.isClosing()) return;
    const text = event.results[0]?.transcript?.trim() ?? '';
    if (!text) return;
    voiceTextRef.current = text;
  });
  useSpeechRecognitionEvent('end', () => {
    if (!voiceEventsActive.current) return;
    if (voiceSettings.asrProvider !== 'system') return;
    if (systemVoiceGuard.consumeTerminalEnd()) {
      // Native events have no session ID. Consume the cancelled/failed session's
      // terminal end before allowing another recording to start.
      setSystemVoiceClosing(false);
      voiceTextRef.current = '';
      return;
    }
    const text = voiceTextRef.current.trim();
    resetVoice();
    if (text) setDraft((current) => `${current.trim() ? `${current.trim()}\n` : ''}${text}`);
  });
  useSpeechRecognitionEvent('error', (event) => {
    if (!voiceEventsActive.current) return;
    if (voiceSettings.asrProvider !== 'system') return;
    if (event.error === 'aborted') {
      if (!systemVoiceGuard.isClosing()) {
        markSystemVoiceClosing();
        resetVoice();
      }
      return;
    }
    if (systemVoiceGuard.isClosing()) return;
    markSystemVoiceClosing();
    resetVoice();
    Alert.alert('语音识别未完成', event.message || '请检查麦克风权限和系统语音识别服务后重试。');
  });
  useEffect(() => () => {
    voiceStartGeneration.current += 1;
    voiceStopRequested.current = true;
    voiceStarting.current = false;
    clearVoiceFinishTimer();
    ExpoSpeechRecognitionModule.abort();
    cloudSessionRef.current?.abort();
    void dshSessionRef.current?.cancel();
    dshSessionRef.current = null;
    stopCloudAudio();
  }, [clearVoiceFinishTimer, stopCloudAudio]);

  const canPrompt = scopes.includes('prompt');
  const feedbackClient = useMemo<MessageFeedbackClient>(() => ({
    list: () => authorized((url, token) => getMobileMessageFeedback(url, token, sessionId, { deviceId, workspaceId })),
    put: (messageId, input) => authorized((url, token) => putMobileMessageFeedback(url, token, sessionId, messageId, {
      ...input, deviceId, workspaceId,
    })),
    delete: (messageId, input) => authorized((url, token) => deleteMobileMessageFeedback(url, token, sessionId, messageId, {
      ...input, deviceId, workspaceId,
    })),
  }), [authorized, deviceId, sessionId, workspaceId]);
  const messageFeedback = useMessageFeedback({
    sessionKey: playbackScope,
    enabled: canPrompt && Boolean(sessionId && deviceId && workspaceId),
    client: feedbackClient,
    createRequestId: () => createRequestId('mfb'),
    describeError: describeMobileApiError,
    notify: Alert.alert,
  });
  const openFeedback = (messageId: string, rating: MobileMessageFeedbackRating): void => {
    const { state } = messageFeedback;
    if (state.busyId !== null) return;
    if (state.status === 'error') {
      void messageFeedback.refresh().then((loaded) => {
        if (!loaded) Alert.alert('评价暂不可用', '暂时无法读取回复评价，请检查网络后重试。');
      });
      return;
    }
    if (state.status !== 'ready') return;
    const existing = state.items[messageId];
    if (existing?.rating === rating) {
      void messageFeedback.remove(messageId);
      return;
    }
    setFeedbackDraftScope(playbackScope);
    setFeedbackDraft({
      messageId,
      rating,
      ...(existing?.category ? { category: existing.category } : {}),
      note: existing?.note ?? '',
    });
  };
  const [historyHeight, setHistoryHeight] = useState(0);
  const [queueHeight, setQueueHeight] = useState(0);
  const readQueue = useCallback(() => authorized((url, token) =>
    getSessionQueue(url, token, sessionId, { deviceId, workspaceId })),
  [authorized, deviceId, sessionId, workspaceId]);
  const updateQueue = useCallback((itemId: string, action: QueueAction) => {
    const previous = queueActionAttempt.current;
    const requestId = previous?.itemId === itemId && previous.action === action
      ? previous.requestId : createRequestId('mqu');
    queueActionAttempt.current = { itemId, action, requestId };
    return authorized((url, token) => updateSessionQueue(url, token, sessionId, {
      requestId, deviceId, workspaceId, itemId, action,
    })).then((result) => {
      queueActionAttempt.current = null;
      return result;
    }, (cause: unknown) => {
      if (cause instanceof MobileApiError && cause.status >= 400 && cause.status < 500
        && !['request_in_flight', 'idempotency_conflict'].includes(cause.code)) queueActionAttempt.current = null;
      throw cause;
    });
  }, [authorized, deviceId, sessionId, workspaceId]);
  const running = transcript?.active === true;
  const queue = useSessionQueue(readQueue, updateQueue, Boolean(screenFocused && appActive && canPrompt && sessionId && deviceId && workspaceId), running);
  const refreshQueue = queue.refresh;
  const actOnQueue = (id: string, action: QueueAction) => {
    void queue.act(id, action).catch((cause: unknown) => {
      Alert.alert(action === 'steer' ? '插话未确认' : '删除未确认',
        cause instanceof MobileApiError && cause.code === 'conflict' ? '这条消息或当前轮的状态已变化，请查看最新队列。' : describeMobileApiError(cause));
    });
  };
  const canCancel = scopes.includes('cancel');
  const cancelContext = useRef({ scope: playbackScope, running, canCancel });
  useLayoutEffect(() => {
    cancelContext.current = { scope: playbackScope, running, canCancel };
  }, [canCancel, playbackScope, running]);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);
  const currentModelName = modelCatalog ? modelLabel(modelCatalog, modelCatalog.effective) : undefined;
  const openModelSheet = useCallback(() => {
    Keyboard.dismiss();
    setModelSheetOpen(true);
    void refreshModel();
  }, [refreshModel]);
  const openExpertSheet = useCallback(() => {
    setExpertSheetOpen(true);
    void refreshGeneratedExperts();
  }, [refreshGeneratedExperts]);
  const openMoreOptions = useCallback(() => {
    Keyboard.dismiss();
    setMoreOptionsOpen(true);
    void refreshModel();
  }, [refreshModel]);
  const sessionInteractions = interactions.filter((item) => interactionBelongsToSession(item, { sessionId, deviceId, workspaceId }));
  const loadLatest = useCallback(
    async (mode: 'initial' | 'refresh' | 'silent' = 'silent') => {
      if (!sessionId || !deviceId || !workspaceId) {
        setError('会话参数不完整，请返回后重试。');
        setLoading(false);
        return;
      }
      if (inflight.current) {
        syncRequestedRef.current = true;
        return;
      }
      inflight.current = true;
      const syncGeneration = nextMobileCacheWriteGeneration();
      if (mode === 'initial') setLoading(true);
      if (mode === 'refresh') {
        setRefreshing(true);
        refreshPreset();
        void refreshQueue().catch(() => undefined);
      }
      try {
        const readLegacy = async () => {
          const page = await authorized((serverUrl, token) =>
            getMobileTranscript(serverUrl, token, sessionId, { deviceId, workspaceId, limit: 30 }));
          const messages = recentTurnMessages(page.messages, 30);
          const trimmedOlder = messages.length < page.messages.length && messages[0] !== undefined;
          return trimmedOlder && messages[0]
            ? { ...page, messages, nextCursor: String(messages[0].seq), hasMore: true }
            : { ...page, messages };
        };
        let next: MobileTranscript;
        let nextUpsertMessages: MobileMessage[] | undefined;
        let nextSyncCursor: string | undefined;
        let resetProjection = false;
        if (cacheScope && !syncUnsupportedRef.current) {
          try {
            const synced = await authorized((serverUrl, token) => readSessionSyncLatest({
              current: transcriptRef.current,
              cursor: parseMobileSessionSyncCursor(syncCursorRef.current),
              request: (afterSeq) => getMobileSessionSync(serverUrl, token, sessionId, {
                deviceId, workspaceId, afterSeq, limit: 100,
              }),
            }));
            next = synced.transcript;
            nextUpsertMessages = synced.upsertMessages;
            nextSyncCursor = synced.cursor;
            resetProjection = synced.resetProjection;
            syncCursorRef.current = nextSyncCursor;
          } catch (cause) {
            if (!isSessionSyncUnsupported(cause)) throw cause;
            syncUnsupportedRef.current = true;
            next = await readLegacy();
          }
        } else {
          next = await readLegacy();
        }
        const incomingMessages = nextUpsertMessages ?? next.messages;
        const previousLatest = transcriptRef.current?.messages ?? [];
        transcriptRef.current = next;
        setTranscript(next);
        setTurnInfos((prev) => mergeTurnInfoList(resetProjection ? [] : prev, next.turns ?? []));
        if (resetProjection) {
          setOlder([]);
          // A rebuilt projection also invalidates the old backward page cursor.
          cursorInitialized.current = true;
          setOlderCursor(next.nextCursor);
          setOlderHasMore(next.hasMore);
        } else {
          const latestIds = new Set(next.messages.map((message) => message.seq));
          setOlder((current) => dedupeAndSortMobileMessages([...current, ...previousLatest, ...incomingMessages])
            .filter((message) => !latestIds.has(message.seq)));
        }
        setDeviceOnline(true);
        if (cacheScope) {
          void mobileCache.writeTranscript(cacheScope, { ...next, messages: incomingMessages }, nextSyncCursor, {
            accountGeneration: cacheGeneration,
            generation: syncGeneration,
            replace: resetProjection,
          }).catch(() => undefined);
        }
        syncStateRef.current = recordSessionSyncSuccess(syncStateRef.current);
        setSyncState(syncStateRef.current);
        setOptimistic((current) => {
          if (!current) return current;
          const matched = next.messages.some(
            (message) => message.role === 'user' && message.text === current.text,
          );
          return matched ? null : current;
        });
        setPendingReply((current) => current ? resolvePendingReply(current, next) : current);
        latestSeqRef.current = next.messages.reduce(
          (highest, message) => Math.max(highest, message.seq),
          0,
        );
        setAssistantStream((current) => shouldClearAssistantStream(current, next.messages) && current.text
          ? { ...current, text: '' }
          : current);
        if (!cursorInitialized.current) {
          cursorInitialized.current = true;
          setOlderCursor(next.nextCursor);
          setOlderHasMore(next.hasMore);
        }
        setError(null);
      } catch (cause) {
        const accessRevoked = cause instanceof MobileApiError
          && ['forbidden', 'not_found', 'workspace_forbidden', 'workspace_mismatch'].includes(cause.code);
        const nextSyncState = recordSessionSyncFailure(syncStateRef.current, cause, Date.now());
        syncStateRef.current = nextSyncState;
        setSyncState(nextSyncState);
        setDeviceOnline(nextSyncState.connectorLikelyOffline ? false : undefined);
        if (mode !== 'silent' || accessRevoked) setError(describeMobileApiError(cause));
        if (cacheScope && accessRevoked) {
          transcriptRef.current = null;
          syncCursorRef.current = null;
          setTranscript(null);
          setOlder([]);
          setTurnInfos([]);
          void mobileCache.clearTranscript(cacheScope, { sessionId, deviceId, workspaceId }, syncGeneration).catch(() => undefined);
        }
      } finally {
        inflight.current = false;
        setLoading(false);
        setRefreshing(false);
        if (syncRequestedRef.current) {
          syncRequestedRef.current = false;
          void loadLatest('silent');
        }
      }
    },
    [authorized, cacheGeneration, cacheScope, deviceId, sessionId, workspaceId, refreshPreset, refreshQueue],
  );

  const syncActive = screenFocused && appActive && cacheReady;
  const awaitingReply = sending || pendingReply !== null || transcript?.active === true;
  const expertSelectionBlocked = sending || awaitingReply;
  const expertSelectionDisabledReason = awaitingReply || sending ? '发送或执行中，完成后再选择专家' : null;
  const expertRejection = transcript?.expertRejected && transcript.expertRejected.at > dismissedExpertRejectionAt
    ? transcript.expertRejected
    : null;
  const shouldStream = shouldOpenSessionStream(syncActive, Boolean(session && sessionId && deviceId && workspaceId));
  const pollInterval = sessionPollIntervalMs({ syncActive, streamConnected, awaitingReply });

  useEffect(() => {
    const subscription = AppState.addEventListener('change', (state) => {
      setAppActive(state === 'active');
    });
    return () => subscription.remove();
  }, []);

  useEffect(() => {
    if (!syncActive) return;
    const timer = setTimeout(() => void loadLatest('silent'), 0);
    return () => clearTimeout(timer);
  }, [loadLatest, syncActive]);

  useEffect(() => {
    if (pollInterval === null) return;
    const timer = setInterval(() => {
      void loadLatest('silent');
    }, pollInterval);
    return () => clearInterval(timer);
  }, [loadLatest, pollInterval]);

  useEffect(() => {
    if (!awaitingReply) return;
    const timer = setInterval(() => setNowTick(Date.now()), 1_000);
    return () => clearInterval(timer);
  }, [awaitingReply]);

  useEffect(() => {
    if (!shouldStream) return;
    let disposed = false;
    let socket: { close: () => void } | null = null;
    let retryTimer: ReturnType<typeof setTimeout> | undefined;
    let attempts = 0;
    let retryScheduled = false;
    let terminal = false;
    let connectedAt = 0;

    function scheduleReconnect(): void {
      if (disposed || retryScheduled || terminal) return;
      retryScheduled = true;
      const delay = streamBackoffDelay(attempts);
      attempts += 1;
      retryTimer = setTimeout(() => {
        retryScheduled = false;
        void connect();
      }, delay);
    }

    async function connect(): Promise<void> {
      if (disposed || terminal) return;
      try {
        const current = await connection();
        if (disposed || terminal) return;
        socket = openSessionStream(
          {
            serverUrl: current.serverUrl,
            accessToken: current.accessToken,
            deviceId,
            workspaceId,
            sessionId,
          },
          {
            onOpen: () => {
              if (disposed || terminal) return;
              // The handshake alone does not prove the subscription is healthy.
              // Only a connection that stays up for a while resets the backoff.
              connectedAt = Date.now();
              setStreamConnected(true);
              void loadLatest('silent');
            },
            onClose: () => {
              if (disposed) return;
              setStreamConnected(false);
              scheduleReconnect();
            },
            onStart: (attemptId) => {
              setAssistantStream((current) => beginAssistantStream(current, attemptId, latestSeqRef.current));
            },
            onDelta: (text, attemptId) => {
              setAssistantStream((current) => appendAssistantDelta(current, attemptId, text));
            },
            onEnd: (attemptId) => {
              setAssistantStream((current) => endAssistantStream(current, attemptId));
              void loadLatest('silent');
            },
            onRefresh: () => {
              void loadLatest('silent');
            },
            onModelRefresh: () => {
              void refreshModel(true);
            },
            onError: (error) => {
              if (disposed) return;
              if (!error.retryable || isTerminalStreamError(error.code)) {
                // A superseded or revoked subscription must not be fought over.
                terminal = true;
                setStreamConnected(false);
                if (retryTimer !== undefined) clearTimeout(retryTimer);
                socket?.close();
              }
            },
          },
        );
      } catch {
        if (disposed || terminal) return;
        setStreamConnected(false);
        scheduleReconnect();
      }
    }

    // Reset the backoff only once a connection has stayed open long enough.
    const stabilityTimer = setInterval(() => {
      if (!disposed && !terminal && connectedAt > 0 && isStreamStable(connectedAt, Date.now())) {
        attempts = 0;
        connectedAt = 0;
      }
    }, 5_000);

    setAssistantStream((current) => current.clearAfter === 0
      ? { ...current, clearAfter: latestSeqRef.current }
      : current);
    void connect();
    return () => {
      disposed = true;
      setStreamConnected(false);
      clearInterval(stabilityTimer);
      if (retryTimer !== undefined) clearTimeout(retryTimer);
      socket?.close();
    };
  }, [
    connection,
    deviceId,
    loadLatest,
    refreshModel,
    session?.accessToken,
    sessionId,
    shouldStream,
    workspaceId,
  ]);

  const partialInflightRef = useRef<Set<string>>(new Set());
  // Long partial replies are hydrated a few at a time so a transcript with many
  // truncated messages does not fan out into dozens of parallel range reads.
  const PARTIAL_HYDRATE_CONCURRENCY = 2;
  const scopeRef = useRef(playbackScope);
  useEffect(() => {
    scopeRef.current = playbackScope;
  }, [playbackScope]);

  const rawMessages = useMemo(() => {
    const map = new Map<number, MobileMessage>();
    for (const message of [...older, ...(transcript?.messages ?? [])]) {
      map.set(message.seq, message);
    }
    const result = [...map.values()].sort((left, right) => left.seq - right.seq);
    if (optimistic) {
      result.push({
        ...optimistic,
        seq: Number.MAX_SAFE_INTEGER,
      });
    }
    return result;
  }, [older, optimistic, transcript]);

  const currentFullTexts = useMemo(
    () => (fullTextState.scope === playbackScope ? fullTextState.items : new Map<number, string>()),
    [fullTextState, playbackScope],
  );
  const currentPartialErrors = useMemo(
    () => (fullTextState.scope === playbackScope ? fullTextState.errors : new Set<number>()),
    [fullTextState, playbackScope],
  );
  const messages = useMemo(() => {
    if (currentFullTexts.size === 0) return rawMessages;
    return rawMessages.map((message) => {
      if (message.partialText !== true) return message;
      const full = currentFullTexts.get(message.seq);
      return full !== undefined ? { ...message, text: full, partialText: false } : message;
    });
  }, [currentFullTexts, rawMessages]);

  const conversation = useMemo(
    () => messages.filter((message) => !(message.role === 'user' && isInjectedContext(message.text))),
    [messages],
  );
  const turns = useMemo(() => groupTurns(conversation, turnInfos), [conversation, turnInfos]);

  const hydratePartial = useCallback((target: MobileMessage) => {
    const scopeAtStart = playbackScope;
    const inflightKey = `${scopeAtStart}:${target.seq}`;
    if (partialInflightRef.current.has(inflightKey)) return;
    if (partialInflightRef.current.size >= PARTIAL_HYDRATE_CONCURRENCY) return;
    partialInflightRef.current.add(inflightKey);
    void (async () => {
      try {
        const full = await readFullMessageContent(
          (offsetBytes, limitBytes) => authorized((serverUrl, token) =>
            getMobileMessageContent(serverUrl, token, sessionId, {
              deviceId, workspaceId, seq: target.seq, offsetBytes, limitBytes,
            })),
          { expectedSessionId: sessionId, expectedSeq: target.seq },
        );
        if (scopeRef.current !== scopeAtStart) return;
        setFullTextState((prev) => {
          if (scopeRef.current !== scopeAtStart) return prev;
          const items = new Map(prev.scope === scopeAtStart ? prev.items : new Map<number, string>());
          items.set(target.seq, full);
          const errors = new Set(prev.scope === scopeAtStart ? prev.errors : []);
          errors.delete(target.seq);
          return { scope: scopeAtStart, items, errors };
        });
      } catch {
        if (scopeRef.current !== scopeAtStart) return;
        setFullTextState((prev) => {
          if (scopeRef.current !== scopeAtStart) return prev;
          const items = prev.scope === scopeAtStart ? prev.items : new Map<number, string>();
          const errors = new Set(prev.scope === scopeAtStart ? prev.errors : []);
          errors.add(target.seq);
          return { scope: scopeAtStart, items, errors };
        });
      } finally {
        partialInflightRef.current.delete(inflightKey);
      }
    })();
  }, [authorized, deviceId, playbackScope, sessionId, workspaceId]);

  useEffect(() => {
    for (const message of rawMessages) {
      if (message.partialText !== true) continue;
      if (currentFullTexts.has(message.seq) || currentPartialErrors.has(message.seq)) continue;
      hydratePartial(message);
    }
  }, [currentFullTexts, currentPartialErrors, hydratePartial, rawMessages]);

  const retryPartial = useCallback((seq: number) => {
    const target = rawMessages.find((message) => message.seq === seq);
    if (!target) return;
    setFullTextState((prev) => {
      if (prev.scope !== playbackScope) return prev;
      const errors = new Set(prev.errors);
      errors.delete(seq);
      return { ...prev, errors };
    });
    hydratePartial(target);
  }, [hydratePartial, playbackScope, rawMessages]);
  const runningIndex = runningTurnIndex(turns, transcript?.active === true);
  const runningTurn = runningIndex >= 0 ? turns[runningIndex] : undefined;
  const runningHasContent = Boolean(
    runningTurn && (runningTurn.steps.length > 0 || runningTurn.replies.length > 0 || runningTurn.attachments.length > 0),
  );

  const waitSeconds = pendingReply
    ? Math.max(0, Math.floor((nowTick - pendingReply.since) / 1_000))
    : 0;
  const waitingTitle = sending
    ? '正在发送指令…'
    : transcript?.active
      ? 'DSH 正在执行…'
      : pendingReply && waitSeconds < 3
        ? '已送达桌面，正在唤醒 DSH…'
        : '已排队，等待 DSH 返回响应…';
  const waitingHint = sending
    ? '正在提交到当前授权会话。'
    : error
      ? '自动刷新暂时失败，请检查桌面与 Server 的连接后重试。'
      : awaitingReply && waitSeconds >= 45
        ? '还没有收到响应。桌面可能正在等待审批、仍在执行，或 Connector 已断开。可以立即刷新确认。'
        : '响应会自动刷新；需要立即确认时可以手动刷新。';
  useEffect(() => {
    let disposed = false;
    let retryTimer: ReturnType<typeof setTimeout> | undefined;
    const resolveAttachmentAuth = async () => {
      try {
        const { serverUrl, accessToken } = await connection();
        if (!disposed) setAttachmentAuth({ serverUrl, accessToken });
      } catch {
        if (disposed) return;
        setAttachmentAuth(null);
        // A transient refresh/network failure must not leave every image blank
        // for the whole time this screen stays open.
        retryTimer = setTimeout(() => void resolveAttachmentAuth(), 1_000);
      }
    };
    void resolveAttachmentAuth();
    return () => {
      disposed = true;
      if (retryTimer !== undefined) clearTimeout(retryTimer);
    };
  }, [connection, session?.accessToken]);

  const canRefreshManually = awaitingReply && (waitSeconds >= 6 || error !== null);
  const lastCompletedTurn = useMemo(() => {
    for (let index = turns.length - 1; index >= 0; index -= 1) {
      if (index === runningIndex) continue;
      const group = turns[index];
      if (group && group.replies.length > 0) return group;
    }
    return undefined;
  }, [turns, runningIndex]);
  useEffect(() => {
    const completed = lastCompletedTurn;
    if (!completed || completed.replies.length === 0) return;
    const closing = completed.closing;
    const lastReply = completed.replies.at(-1);
    const anchorSeq = closing?.seq ?? lastReply?.seq ?? 0;
    if (!speechInitialized.current) {
      speechInitialized.current = true;
      lastSpokenSeq.current = anchorSeq;
      return;
    }
    if (anchorSeq === lastSpokenSeq.current) return;
    if (!voiceHydrated || !voiceSettings.autoPlay) {
      lastSpokenSeq.current = anchorSeq;
      return;
    }
    // Do not start TTS over an active recording. Leave the sequence pending so
    // enabling auto-play is not required again after the recording ends.
    if (!screenFocused || voiceMode || transcript?.active || streamText) return;
    const speechText = markdownToSpeechText(turnReplyMarkdown(completed));
    const targets = turnSpeechTargets(completed, { deviceId, workspaceId, sessionId });
    const firstTarget = targets[0];
    if (!turnReasonAllowsAutoPlay(completed.endReason)) {
      lastSpokenSeq.current = anchorSeq;
      return;
    }
    // Wait until partialText previews finish hydrating so auto-play reads full text.
    if (completed.replies.some((message) => message.partialText === true)) return;
    if (!speechText || (voiceSettings.ttsProvider === 'dsh' && !firstTarget)) return;
    lastSpokenSeq.current = anchorSeq;
    void speak(speechText, {
      key: `${playbackScope}:turn-${completed.key}`,
      ...(voiceSettings.ttsProvider === 'dsh' && firstTarget ? { target: firstTarget, targets } : {}),
    }).catch((cause: unknown) => {
      Alert.alert('语音播报失败', cause instanceof Error ? cause.message : '请稍后重试。');
    });
  }, [deviceId, lastCompletedTurn, playbackScope, screenFocused, sessionId, speak, streamText, transcript?.active, voiceHydrated, voiceMode, voiceSettings.autoPlay, voiceSettings.ttsProvider, workspaceId]);

  const loadOlder = useCallback(async () => {
    if (loadingOlder || (!olderCursor && cachedOlderRef.current.length === 0)) return;
    const syncGeneration = nextMobileCacheWriteGeneration();
    setLoadingOlder(true);
    try {
      // Serve the next page from the local cache first; only fall back to the
      // network once the retained older messages have been paged through.
      const cachedPage = cachedOlderRef.current.slice(-HISTORY_PAGE_SIZE);
      if (cachedPage.length > 0) {
        const cachedPageIds = new Set(cachedPage.map((message) => message.seq));
        cachedOlderRef.current = cachedOlderRef.current.filter((message) => !cachedPageIds.has(message.seq));
        setOlder((current) => {
          const map = new Map<number, MobileMessage>();
          for (const message of [...cachedPage, ...current]) map.set(message.seq, message);
          return [...map.values()].sort((left, right) => left.seq - right.seq);
        });
        setOlderHasMore(cachedOlderRef.current.length > 0 || olderHasMore);
        return;
      }
      const page = await authorized((serverUrl, token) =>
        getMobileTranscript(serverUrl, token, sessionId, {
          deviceId,
          workspaceId,
          cursor: olderCursor,
          limit: 30,
        }),
      );
      setOlder((current) => {
        const map = new Map<number, MobileMessage>();
        for (const message of [...page.messages, ...current]) map.set(message.seq, message);
        return [...map.values()].sort((left, right) => left.seq - right.seq);
      });
      setOlderCursor(page.nextCursor);
      setOlderHasMore(page.hasMore);
      setTurnInfos((prev) => mergeTurnInfoList(prev, page.turns ?? []));
      const historyTranscript = transcriptRef.current
        ? { ...transcriptRef.current, hasMore: page.hasMore, nextCursor: page.nextCursor }
        : page;
      transcriptRef.current = historyTranscript;
      setTranscript((current) => current ? { ...current, hasMore: page.hasMore, nextCursor: page.nextCursor } : current);
      if (cacheScope) {
        void mobileCache.writeTranscript(cacheScope, {
          ...page,
          active: historyTranscript.active,
          turnEndSeq: historyTranscript.turnEndSeq,
          expertRejected: historyTranscript.expertRejected,
        }, undefined, { accountGeneration: cacheGeneration, generation: syncGeneration }).catch(() => undefined);
      }
    } catch (cause) {
      Alert.alert('加载更早消息失败', describeMobileApiError(cause));
    } finally {
      setLoadingOlder(false);
    }
  }, [authorized, cacheGeneration, cacheScope, deviceId, loadingOlder, olderCursor, olderHasMore, sessionId, workspaceId]);

  /** Reads one picked local file into memory for upload. */
  const readAttachmentBytes = useCallback(async (uri: string): Promise<Uint8Array> => {
    const file = new File(uri);
    const bytes = await file.bytes();
    return bytes;
  }, []);

  /**
   * Uploads one draft and records the Server id on it. A failure keeps the draft
   * so the user can retry just that item.
   */
  const uploadAttachment = useCallback(
    (item: PromptAttachmentDraft): Promise<PromptAttachmentDraft> => attachmentUploads.current.run(item.localId, async () => {
      setAttachments((current) => current.map((entry) => (entry.localId === item.localId ? { ...entry, state: 'uploading', error: undefined } : entry)));
      try {
        const bytes = await readAttachmentBytes(item.uri);
        const staged = await authorized((serverUrl, token) =>
          uploadMobileAttachment(serverUrl, token, sessionId, {
            deviceId,
            workspaceId,
            name: item.name,
            mime: item.mime,
            bytes,
          }),
        );
        const ready: PromptAttachmentDraft = {
          ...item,
          state: 'ready',
          attachmentId: staged.attachmentId,
          mime: staged.mime,
          bytes: staged.bytes,
          error: undefined,
        };
        setAttachments((current) => current.map((entry) => (entry.localId === item.localId ? ready : entry)));
        return ready;
      } catch (cause) {
        const failed: PromptAttachmentDraft = { ...item, state: 'failed', error: describeMobileApiError(cause) };
        setAttachments((current) => current.map((entry) => (entry.localId === item.localId ? failed : entry)));
        return failed;
      }
    }),
    [authorized, deviceId, readAttachmentBytes, sessionId, workspaceId],
  );

  /** Opens one system picker and stages whatever the user chose. */
  const addAttachments = useCallback(
    async (source: AttachmentSource) => {
      const picked = await pickAttachments(source, { remainingSlots: MAX_PROMPT_ATTACHMENTS - attachments.length });
      if (picked.kind === 'canceled') return;
      if (picked.kind === 'denied') {
        Alert.alert('无法添加附件', picked.reason);
        return;
      }
      const accepted: PromptAttachmentDraft[] = [];
      let rejected: string | null = null;
      const next = [...attachments];
      for (const candidate of picked.drafts) {
        const admission = admitAttachment(candidate, next);
        if (admission.ok) {
          next.push(admission.draft);
          accepted.push(admission.draft);
        } else rejected = admission.reason;
      }
      // A state updater must stay pure and may run after this function resumes.
      // Merge the independently collected picks so their uploads always start.
      setAttachments((current) => [
        ...current,
        ...accepted.filter((candidate) => !current.some((item) => item.localId === candidate.localId)),
      ]);
      if (rejected) Alert.alert('部分附件未添加', rejected);
      if (accepted.length === 0) return;
      setUploadingAttachments(true);
      try {
        for (const item of accepted) await uploadAttachment(item);
      } finally {
        setUploadingAttachments(false);
      }
    },
    [attachments, uploadAttachment],
  );

  const removeAttachment = useCallback((localId: string) => {
    setAttachments((current) => current.filter((item) => item.localId !== localId));
  }, []);

  const retryAttachment = useCallback(
    (localId: string) => {
      const item = attachments.find((entry) => entry.localId === localId);
      if (!item || item.state === 'uploading') return;
      void uploadAttachment(item);
    },
    [attachments, uploadAttachment],
  );

  const send = async () => {
    const text = draft.trim();
    const expert = selectedExpert;
    if (submittingPrompt.current || !canSubmitPrompt(text, attachments) || sending || uploadingAttachments || !canPrompt || modelPending) return;
    if (expert && awaitingReply) {
      Alert.alert('暂不能发送专家消息', '当前会话正在执行或等待响应，完成后再选择并发送专家。');
      return;
    }
    if (expert) {
      const bodyError = generatedExpertBodyError(text);
      if (bodyError) {
        Alert.alert('专家消息未发送', bodyError);
        return;
      }
    }
    // Use the post-upload snapshot: the original React state still contains
    // local/failed entries and none of the ids returned by these uploads.
    submittingPrompt.current = true;
    let stagedAttachments = attachments;
    if (attachments.some((item) => item.state !== 'ready')) {
      setUploadingAttachments(true);
      try {
        stagedAttachments = await uploadPendingAttachments(attachments, uploadAttachment);
      } catch (cause) {
        submittingPrompt.current = false;
        Alert.alert('附件上传失败', describeMobileApiError(cause));
        return;
      } finally {
        setUploadingAttachments(false);
      }
    }
    if (!readyToSend(stagedAttachments)) {
      submittingPrompt.current = false;
      return;
    }
    const stagedIds = attachmentIds(stagedAttachments);
    const attachmentKey = JSON.stringify(stagedIds);
    const expertKey = generatedExpertSelectionKey(expert);
    const previous = promptAttempt.current;
    const sameAttempt = previous?.text === text && previous.attachments === attachmentKey && previous.expert === expertKey;
    const requestId = sameAttempt ? previous.requestId : createRequestId('mpr');
    promptAttempt.current = { text, attachments: attachmentKey, expert: expertKey, requestId };
    const afterSeq = (transcript?.messages ?? []).reduce(
      (highest, message) => Math.max(highest, message.seq),
      0,
    );
    setSending(true);
    setDraft('');
    setAttachments([]);
    const optimisticAttachments = stagedAttachments.map((item) => ({
      attachmentId: item.attachmentId ?? item.localId,
      kind: item.kind,
      name: item.name,
      mime: item.mime,
      bytes: item.bytes,
      source: 'message',
      state: 'ready',
    }));
    const optimisticText = expert ? generatedExpertPromptText(expert, text) : text;
    if (!running) setOptimistic({
      id: `local-${requestId}`,
      seq: Number.MAX_SAFE_INTEGER,
      role: 'user',
      text: optimisticText,
      ...(expert ? { expert: { command: expert.command, displayName: expert.displayName, status: 'ready' as const } } : {}),
      ...(optimisticAttachments.length > 0 ? { attachments: optimisticAttachments } : {}),
      occurredAt: new Date().toISOString(),
    });
    if (!running) stickToBottom.current = true;
    try {
      await authorized((serverUrl, token) => promptMobileSession(serverUrl, token, sessionId, {
        requestId,
        deviceId,
        workspaceId,
        text,
        ...(stagedIds.length > 0 ? { attachmentIds: stagedIds } : {}),
        ...(expert ? { expert } : {}),
      }));
      promptAttempt.current = null;
      setSelectedExpert(null);
      const queueItems = await refreshQueue().catch(() => null);
      if (queueItems?.some((item) => item.requestId === requestId)) {
        // The actual Host placement, not the click-time running snapshot, wins.
        setOptimistic(null);
      } else {
        // It may have started or been consumed before the queue read; keep a
        // conservative pending state until the matching user/turn is observed.
        setPendingReply({ since: Date.now(), afterSeq, text: optimisticText });
        if (queueItems === null) Alert.alert('指令已提交', '暂时无法读取桌面队列，请稍后刷新。');
      }
      setNowTick(Date.now());
      await loadLatest('silent');
    } catch (cause) {
      if (!running) {
        setOptimistic(null);
        setPendingReply(null);
      }
      // A definite refusal permits a corrected submission, while an unknown
      // result must retain the original requestId for this draft.
      const definite = (cause instanceof MobileApiError && cause.status >= 400 && cause.status < 500
        && !['request_in_flight', 'idempotency_conflict'].includes(cause.code))
        || (expert !== null && isDefiniteGeneratedExpertError(cause));
      if (definite) {
        promptAttempt.current = null;
      }
      if (expert && cause instanceof MobileApiError
        && (cause.code === 'expert_changed' || cause.code === 'expert_unavailable')) {
        setSelectedExpert(null);
      }
      setDraft(text);
      setAttachments(stagedAttachments);
      Alert.alert('发送失败', describeMobileApiError(cause));
    } finally {
      submittingPrompt.current = false;
      setSending(false);
    }
  };

  const cancel = () => {
    Alert.alert('停止当前执行？', '只会取消这个会话当前的 Turn，不会删除会话或已生成的内容。', [
      { text: '继续执行', style: 'cancel' },
      {
        text: '停止',
        style: 'destructive',
        onPress: () => {
          const current = cancelContext.current;
          if (!mountedRef.current || current.scope !== playbackScope || !current.running || !current.canCancel) return;
          if (cancelAttempt.current?.scope === playbackScope) return;
          const requestId = createRequestId('mcan');
          cancelAttempt.current = { scope: playbackScope, requestId };
          setCancellingScope(playbackScope);
          void authorized((serverUrl, token) =>
            cancelMobileSession(serverUrl, token, sessionId, {
              requestId,
              deviceId,
              workspaceId,
            }),
          )
            .then(() => {
              if (!mountedRef.current || cancelContext.current.scope !== playbackScope
                || cancelAttempt.current?.requestId !== requestId) return;
              setPendingReply(null);
              return loadLatest('silent');
            })
            .catch((cause: unknown) => {
              if (mountedRef.current && cancelContext.current.scope === playbackScope
                && cancelAttempt.current?.requestId === requestId) {
                Alert.alert('停止失败', describeMobileApiError(cause));
              }
            })
            .finally(() => {
              if (cancelAttempt.current?.requestId !== requestId) return;
              cancelAttempt.current = null;
              if (mountedRef.current) {
                setCancellingScope((current) => current === playbackScope ? null : current);
              }
            });
        },
      },
    ]);
  };

  const startCloudVoice = async (generation: number) => {
    if (Platform.OS === 'web') throw new Error('浏览器无法传递火山 ASR 所需的 WebSocket 鉴权头，请改用系统 ASR 或移动端 Development Build。');
    const permission = await requestRecordingPermissionsAsync();
    if (!permission.granted) throw new Error('请允许麦克风权限后重试。');
    if (generation !== voiceStartGeneration.current || voiceStopRequested.current) return;

    let session: VolcAsrSession;
    session = openVolcAsrSession(
      { apiKey: voiceSettings.apiKey, endpoint: voiceSettings.endpoint, protocol: voiceSettings.asrProtocol },
      {
        onOpen: () => {
          void (async () => {
            try {
              if (generation !== voiceStartGeneration.current || voiceStopRequested.current) {
                session.abort();
                return;
              }
              audioStreamOwnerRef.current = generation;
              await setAudioModeAsync(RECORDING_AUDIO_MODE);
              if (generation !== voiceStartGeneration.current || voiceStopRequested.current) {
                stopCloudAudio(generation);
                session.abort();
                return;
              }
              await audioStream.start();
              if (generation !== voiceStartGeneration.current || voiceStopRequested.current) {
                stopCloudAudio(generation);
                session.abort();
                return;
              }
              if (audioStream.sampleRate !== 16_000 || audioStream.channels !== 1) {
                throw new Error(`当前麦克风输出为 ${audioStream.sampleRate} Hz / ${audioStream.channels} 声道，无法按 16 kHz 单声道识别。`);
              }
              voiceStarting.current = false;
              setVoicePreparing(false);
              setVoiceListening(true);
              setVoiceStopping(false);
            } catch (cause) {
              if (generation === voiceStartGeneration.current) failCloudVoice(cause);
              else {
                stopCloudAudio(generation);
                session.abort();
              }
            }
          })();
        },
        onText: (text) => {
          if (generation !== voiceStartGeneration.current) return;
          voiceTextRef.current = text;
              },
        onComplete: (text) => {
          if (generation === voiceStartGeneration.current) finishCloudVoice(text);
        },
        onError: (cause) => {
          if (generation === voiceStartGeneration.current) failCloudVoice(cause);
        },
      },
    );
    cloudSessionRef.current = session;
  };

  const startVoice = async () => {
    if (!voiceHydrated || !voiceSettings.enabled || voiceListening || voiceStarting.current || !systemVoiceGuard.canStart()) return;
    const generation = ++voiceStartGeneration.current;
    voiceStarting.current = true;
    voiceTextRef.current = '';
    voiceCancelArmedRef.current = false;
    pendingPcmRef.current = null;
    voiceStopRequested.current = false;
    clearVoiceFinishTimer();
    setVoicePreparing(true);
    setVoiceStopping(false);
    setVoiceCancelArmed(false);
    setVoiceMode(true);
    try {
      // Recording owns the audio session; keep a cloud reply paused so it can
      // resume from the same position after the user finishes speaking.
      await pauseSpeaking({ forRecording: true });
      if (generation !== voiceStartGeneration.current || voiceStopRequested.current) return;
      if (voiceSettings.asrProvider === 'dsh') {
        const permission = await requestRecordingPermissionsAsync();
        if (!permission.granted) throw new Error('请允许麦克风权限后重试。');
        const scope = { deviceId, workspaceId };
        const startRequestId = createRequestId('asr_start');
        const session = new DshAsrUploadSession({
          start: (signal) => authorized((serverUrl, token) => startMobileSpeechAsr(serverUrl, token, scope, {
            requestId: startRequestId, language: 'auto', signal,
          })),
          upload: (uploadId, seq, pcm, signal) => authorized((serverUrl, token) => uploadMobileSpeechAsrChunk(serverUrl, token, {
            ...scope, uploadId, seq,
          }, pcm, signal)),
          finish: async (uploadId, requestId, signal) => {
            const result = await authorized((serverUrl, token) => finishMobileSpeechAsr(serverUrl, token, { ...scope, uploadId, requestId }, signal));
            return result.text;
          },
          cancel: (uploadId) => authorized((serverUrl, token) => cancelMobileSpeechAsr(serverUrl, token, { ...scope, uploadId })),
        }, createRequestId('asr_finish'));
        dshSessionRef.current = session;
        await session.start();
        if (generation !== voiceStartGeneration.current || voiceStopRequested.current) {
          await session.cancel();
          return;
        }
        audioStreamOwnerRef.current = generation;
        await setAudioModeAsync(RECORDING_AUDIO_MODE);
        await audioStream.start();
        if (generation !== voiceStartGeneration.current || voiceStopRequested.current) {
          stopCloudAudio(generation);
          await session.cancel();
          return;
        }
        voiceStarting.current = false;
        setVoicePreparing(false);
        setVoiceListening(true);
        setVoiceStopping(false);
        return;
      }
      if (voiceSettings.asrProvider === 'volcengine') {
        await startCloudVoice(generation);
        return;
      }
      if (!ExpoSpeechRecognitionModule.isRecognitionAvailable()) {
        throw new Error('请启用系统语音识别服务后重试。');
      }
      const permission = await ExpoSpeechRecognitionModule.requestPermissionsAsync();
      if (!permission.granted) throw new Error('请允许麦克风和系统语音识别权限后重试。');
      if (generation !== voiceStartGeneration.current || voiceStopRequested.current) return;
      ExpoSpeechRecognitionModule.start({ lang: voiceSettings.language, interimResults: true, continuous: false, maxAlternatives: 1 });
    } catch (cause) {
      if (generation !== voiceStartGeneration.current) return;
      if (voiceSettings.asrProvider === 'volcengine' || voiceSettings.asrProvider === 'dsh') failCloudVoice(cause);
      else {
        resetVoice();
        Alert.alert('无法启动语音识别', cause instanceof Error ? cause.message : '请稍后重试。');
      }
    }
  };
  const stopVoice = () => {
    voiceStopRequested.current = true;
    if (voiceStarting.current) {
      voiceStartGeneration.current += 1;
      cloudSessionRef.current?.abort();
      cloudSessionRef.current = null;
      void dshSessionRef.current?.cancel();
      dshSessionRef.current = null;
      if (voiceSettings.asrProvider === 'system') {
        markSystemVoiceClosing();
        ExpoSpeechRecognitionModule.abort();
      }
      stopCloudAudio();
      resetVoice();
      return;
    }
    voiceTouchStartY.current = null;
    voiceCancelArmedRef.current = false;
    setVoiceCancelArmed(false);
    setVoiceStopping(true);
    if (voiceSettings.asrProvider === 'dsh') {
      const session = dshSessionRef.current;
      if (!session) {
        resetVoice();
        return;
      }
      const currentGeneration = voiceStartGeneration.current;
      stopCloudAudio();
      void session.finish().then((text) => {
        if (currentGeneration === voiceStartGeneration.current) finishCloudVoice(text);
      }).catch((cause: unknown) => {
        if (currentGeneration === voiceStartGeneration.current) failCloudVoice(cause);
      });
      return;
    }
    if (voiceSettings.asrProvider === 'volcengine') {
      const session = cloudSessionRef.current;
      if (!session) {
        resetVoice();
        return;
      }
      stopCloudAudio();
      try {
        session.finish(pendingPcmRef.current ?? undefined);
        pendingPcmRef.current = null;
        clearVoiceFinishTimer();
        voiceFinishTimerRef.current = setTimeout(() => {
          failCloudVoice(new Error('火山 ASR 等待最终结果超时，请重试。'));
        }, 30_000);
      } catch (cause) {
        failCloudVoice(cause);
      }
      return;
    }
    ExpoSpeechRecognitionModule.stop();
  };
  const cancelVoice = () => {
    voiceStopRequested.current = true;
    voiceStartGeneration.current += 1;
    clearVoiceFinishTimer();
    cloudSessionRef.current?.abort();
    cloudSessionRef.current = null;
    void dshSessionRef.current?.cancel();
    dshSessionRef.current = null;
    if (voiceSettings.asrProvider === 'system') {
      markSystemVoiceClosing();
      ExpoSpeechRecognitionModule.abort();
    }
    stopCloudAudio();
    resetVoice();
  };
  const openNewSession = (nextDeviceId = deviceId, nextWorkspaceId = workspaceId) => {
    setDrawerOpen(false);
    router.replace({
      pathname: '/new-session',
      params: { deviceId: nextDeviceId, workspaceId: nextWorkspaceId },
    });
  };
  const openDrawerSession = (next: MobileSession) => {
    setDrawerOpen(false);
    if (sameSession(next, { deviceId, workspaceId, sessionId })) return;
    router.replace({ pathname: '/session/[sessionId]', params: sessionRouteParams(next) });
  };
  const changeTab = (next: HomeTab) => {
    if (next !== 'sessions') router.setParams({ tab: next });
  };
  const activeFeedbackDraft = feedbackDraftScope === playbackScope ? feedbackDraft : null;
  const voiceActive = voiceMode && (voicePreparing || voiceListening || voiceStopping);
  const queueInset = !voiceActive && queue.items.length > 0 ? queueHeight : 0;
  const showSend =
    !voiceMode && (inputFocused || draft.trim().length > 0 || attachments.length > 0 || sending || uploadingAttachments);
  const sendDisabled = !canSubmitPrompt(draft, attachments) || sending || uploadingAttachments
    || modelPending !== null || (selectedExpert !== null && expertSelectionBlocked);
  const cancelling = cancellingScope === playbackScope;
  const showStop = canCancel && running;
  const stopExecutionAction = showStop ? (
    <StopExecutionButton colors={theme} busy={cancelling} onPress={cancel} />
  ) : null;
  const voiceActiveText = voiceCancelArmed
    ? '松开取消'
    : voicePreparing
      ? '正在准备语音识别…'
      : voiceStopping
        ? '正在完成语音转写…'
        : '松手完成，上移取消';

  return (
    <View
      style={[
        styles.page,
        {
          backgroundColor: theme.background,
          // 只按键盘真实高度留出底部空间，不再由 KeyboardAvoidingView 反推坐标。
          paddingBottom: Platform.OS === 'ios' ? keyboard.height : 0,
        },
      ]}
    >
      <View style={{ paddingTop: insets.top }}>
        <SessionHeader
          Icon={ChatIcon}
          colors={theme}
          title={title}
          deviceName={deviceName || '桌面设备'}
          online={deviceOnline}
          workspaceName={workspaceName}
          refreshing={refreshing}
          onOpenDrawer={() => setDrawerOpen(true)}
          onCreate={() => openNewSession()}
          onRefresh={() => void loadLatest('refresh')}
        />
      </View>

      {error || syncState.showBanner ? (
        <Pressable
          accessibilityRole="button"
          onPress={() => void loadLatest('refresh')}
          style={[styles.error, { backgroundColor: theme.warningSoft, borderColor: theme.warning }]}
        >
          <Text style={[styles.errorText, { color: theme.warning }]}>{error ?? '同步暂时不可用，正在自动重试；已保留当前消息。'}</Text>
          <Text style={[styles.errorAction, { color: theme.warning }]}>重试</Text>
        </Pressable>
      ) : null}

      <View style={styles.historyViewport} onLayout={(event) => setHistoryHeight(event.nativeEvent.layout.height)}>
      <ScrollView
        ref={scrollRef}
        contentContainerStyle={[styles.messages, { paddingBottom: 18 + queueInset }]}
        keyboardShouldPersistTaps="handled"
        onContentSizeChange={() => {
          if (stickToBottom.current) scrollRef.current?.scrollToEnd({ animated: false });
        }}
        onScroll={(event) => {
          const { contentOffset, contentSize, layoutMeasurement } = event.nativeEvent;
          const distance = contentSize.height - layoutMeasurement.height - contentOffset.y;
          stickToBottom.current = distance < 120;
        }}
        scrollEventThrottle={100}
        refreshControl={
          <RefreshControl
            refreshing={refreshing}
            onRefresh={() => void loadLatest('refresh')}
            tintColor={theme.accent}
          />
        }
        showsVerticalScrollIndicator={false}
      >
        {olderHasMore || older.length > 0 ? (
          <Pressable
            accessibilityRole="button"
            disabled={!olderCursor || loadingOlder}
            onPress={() => void loadOlder()}
            style={({ pressed }) => [
              styles.older,
              { borderColor: theme.border, backgroundColor: theme.surface },
              pressed && styles.pressed,
            ]}
          >
            <Text style={[styles.olderText, { color: theme.accent }]}>
              {loadingOlder ? '正在加载…' : olderHasMore ? '加载更早消息' : '已到最早消息'}
            </Text>
          </Pressable>
        ) : null}

        {loading && !transcript ? (
          <View style={styles.loading}>
            <ActivityIndicator color={theme.accent} />
            <Text style={[styles.loadingText, { color: theme.textSecondary }]}>正在读取对话…</Text>
          </View>
        ) : turns.length > 0 ? (
          turns.map((group, index) => {
            const running = index === runningIndex;
            const timeLabel = shouldShowTimeDivider(turns[index - 1], group)
              ? formatTime(new Date(group.startedAt).toISOString())
              : '';
            return (
              <View key={group.key}>
                {timeLabel ? (
                  <Text style={[styles.timeDivider, { color: theme.statusNeutral }]}>{timeLabel}</Text>
                ) : null}
                {group.user ? (
                  <MessageRow
                    attachmentAuth={attachmentAuth}
                    message={group.user}
                    playbackScope={playbackScope}
                    state={
                      optimistic?.id === group.user.id
                        ? sending
                          ? 'sending'
                          : 'queued'
                        : undefined
                    }
                  />
                ) : null}
                <TurnCard
                  attachmentAuth={attachmentAuth}
                  group={group}
                  liveText={running ? streamText : ''}
                  now={nowTick}
                  playbackScope={playbackScope}
                  speechTarget={{ deviceId, workspaceId, sessionId }}
                  running={running}
                  readAloudDisabled={voiceMode}
                  feedback={group.closing ? messageFeedback.state.items[group.closing.id] ?? null : null}
                  feedbackVisible={canPrompt && messageFeedback.state.status !== 'unavailable'}
                  feedbackDisabled={messageFeedback.state.busyId !== null
                    || messageFeedback.state.status === 'idle' || messageFeedback.state.status === 'loading'}
                  feedbackBusy={group.closing?.id !== undefined && messageFeedback.state.busyId === group.closing.id}
                  onFeedback={openFeedback}
                  partialErrors={currentPartialErrors}
                  onRetryPartial={retryPartial}
                />
              </View>
            );
          })
        ) : awaitingReply ? null : (
          <View style={styles.empty}>
            <Text style={[styles.emptyTitle, { color: theme.text }]}>还没有消息</Text>
            <Text style={[styles.emptyCopy, { color: theme.textSecondary }]}>
              这个会话可能是新建的，或者桌面还没有提交第一条内容。
            </Text>
          </View>
        )}

        {awaitingReply && !streamText && !runningHasContent ? (
          <View style={styles.messageRow}>
            <View
              style={[
                styles.bubble,
                styles.bubbleAssistant,
                {
                  backgroundColor: theme.surface,
                  borderColor: theme.border,
                  borderWidth: 1,
                  borderBottomLeftRadius: 6,
                },
              ]}
            >
              <View style={styles.waitingHead}>
                <ActivityIndicator color={theme.accent} size="small" />
                <Text style={[styles.waitingTitle, { color: theme.text }]}>{waitingTitle}</Text>
              </View>
              <Text style={[styles.waitingHint, { color: theme.textSecondary }]}>{waitingHint}</Text>
              {canRefreshManually ? (
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel="立即刷新对话"
                  onPress={() => void loadLatest('refresh')}
                  style={({ pressed }) => [styles.waitingAction, pressed && styles.pressed]}
                >
                  <Text style={[styles.waitingActionText, { color: theme.accent }]}>立即刷新</Text>
                </Pressable>
              ) : null}
            </View>
          </View>
        ) : null}

        {transcript?.truncated ? (
          <Text style={[styles.truncated, { color: theme.textSecondary }]}>
            消息过长，本次已截断显示；完整内容以桌面 DSH 为准。
          </Text>
        ) : null}
      </ScrollView>
      {canPrompt && !voiceActive && queue.items.length > 0 && (
        <SessionQueueOverlay items={queue.items} busy={queue.busy} stale={queue.stale} running={running}
          colors={theme} height={historyHeight} onAction={actOnQueue} onHeightChange={setQueueHeight} />
      )}
      </View>

      <SessionInteractionLayer
        sessionKey={playbackScope}
        interactions={sessionInteractions}
        feedback={feedback}
        busyId={busyId}
        colors={theme}
        bottomInset={insets.bottom}
        keyboardInset={Platform.OS === 'ios' ? keyboard.height : 0}
        keyboardBehavior={Platform.OS === 'ios' ? undefined : 'height'}
        onDecision={decide}
      />

      <View style={[styles.composerDock, { backgroundColor: canPrompt ? theme.background : theme.surface }]}>
        {canPrompt ? (
          <View
            style={[
              styles.composer,
              styles.composerContent,
              {
                backgroundColor: theme.background,
                paddingBottom: 10,
              },
            ]}
          >
          {voiceActive ? (
            <View pointerEvents="none" style={styles.voiceActivePanel}>
              <View style={[styles.voiceGlow, styles.voiceGlowOuter, { backgroundColor: voiceCancelArmed ? theme.danger : theme.accent }]} />
              <View style={[styles.voiceGlow, styles.voiceGlowMiddle, { backgroundColor: voiceCancelArmed ? theme.danger : theme.accent }]} />
              <View style={[styles.voiceGlow, styles.voiceGlowInner, { backgroundColor: voiceCancelArmed ? theme.danger : theme.accent }]} />
              <Text accessibilityLiveRegion="polite" style={[styles.voiceActiveText, { color: voiceCancelArmed ? theme.danger : theme.text }]}>
                {voiceActiveText}
              </Text>
              <View style={[styles.voiceWave, { opacity: voiceStopping ? 0.55 : 1 }]}>
                {VOICE_WAVE_BARS.map((height, index) => (
                  <View
                    key={index}
                    style={[styles.voiceWaveBar, { height, backgroundColor: voiceCancelArmed ? theme.danger : theme.accent }]}
                  />
                ))}
              </View>
            </View>
          ) : null}
          {voiceActive && showStop ? (
            <View pointerEvents="box-none" style={styles.voiceStopExecutionAction}>
              {stopExecutionAction}
            </View>
          ) : null}
          {expertRejection ? (
            <View style={[styles.expertNotice, { backgroundColor: theme.warningSoft, borderColor: theme.warning }]}>
              <Text accessibilityRole="alert" style={[styles.expertNoticeText, { color: theme.warning }]}>
                {`上一条专家消息没有被执行：${expertRejectionMessage(expertRejection.reason)}消息和附件仍在会话记录中，但不会按普通助手发送。请重新选择专家后再发送。`}
              </Text>
              <Pressable accessibilityRole="button" onPress={() => setDismissedExpertRejectionAt(expertRejection.at)}>
                <Text style={[styles.expertNoticeDismiss, { color: theme.warning }]}>知道了</Text>
              </Pressable>
            </View>
          ) : null}
          {!voiceActive && selectedExpert ? (
            <GeneratedExpertChip
              label={`专家 · ${selectedExpert.displayName}`}
              disabled={expertSelectionBlocked}
              colors={theme}
              onPress={openExpertSheet}
              onRemove={() => setSelectedExpert(null)}
            />
          ) : null}
          {voiceActive ? null : (
            <AttachmentDraftBar
              attachments={attachments}
              disabled={sending || uploadingAttachments}
              onAdd={() => {
                setMoreOptionsOpen(true);
                void refreshModel();
              }}
              onRemove={removeAttachment}
              onRetry={retryAttachment}
            />
          )}
          {voiceActive ? null : attachments.filter((item) => item.state === 'failed').map((item) => (
            <Text key={item.localId} style={[styles.attachmentFailure, { color: theme.danger }]}>
              {item.name} 上传失败。{item.error}
            </Text>
          ))}
          <View style={[styles.composeBox, { backgroundColor: theme.surfaceMuted }, inputFocused && styles.composeBoxFocused, voiceActive && styles.composeBoxHidden]}>
            <View style={styles.voiceComposerRow}>
              {!inputFocused ? (
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel={voiceMode ? '切换为键盘输入' : '切换为语音输入'}
                  disabled={!voiceHydrated || !voiceSettings.enabled || voicePreparing || voiceListening || voiceStopping || systemVoiceClosing}
                  onPress={() => setVoiceMode((current) => !current)}
                  style={({ pressed }) => [
                    styles.voiceSwitch,
                    { backgroundColor: voiceMode ? theme.accentSoft : 'transparent', opacity: !voiceHydrated || !voiceSettings.enabled ? 0.45 : 1 },
                    pressed && styles.pressed,
                  ]}
                >
                  <ChatIcon name={voiceMode ? 'keyboard' : 'voice'} color={theme.accent} size={18} />
                </Pressable>
              ) : null}
              {voiceMode ? (
                <View
                  accessible
                  accessibilityRole="button"
                  accessibilityLabel="按住说话，松手完成，上移取消"
                  accessibilityState={{ disabled: !voiceHydrated || !voiceSettings.enabled || voiceStopping || systemVoiceClosing, busy: voicePreparing || voiceStopping }}
                  onStartShouldSetResponder={() => voiceHydrated && voiceSettings.enabled && !voicePreparing && !voiceListening && !voiceStopping && !voiceStarting.current && systemVoiceGuard.canStart()}
                  onResponderTerminationRequest={() => false}
                  onResponderGrant={(event) => {
                    if (voicePreparing || voiceListening || voiceStopping || voiceStarting.current || !systemVoiceGuard.canStart()) return;
                    voiceTouchStartY.current = event.nativeEvent.pageY;
                    void startVoice();
                  }}
                  onResponderMove={(event) => {
                    const startY = voiceTouchStartY.current;
                    if (startY === null || voiceStopping) return;
                    const cancelArmed = shouldCancelVoiceGesture(startY, event.nativeEvent.pageY);
                    if (cancelArmed !== voiceCancelArmedRef.current) {
                      voiceCancelArmedRef.current = cancelArmed;
                      setVoiceCancelArmed(cancelArmed);
                    }
                  }}
                  onResponderRelease={() => {
                    if (voiceTouchStartY.current === null) return;
                    if (voiceCancelArmedRef.current) cancelVoice();
                    else stopVoice();
                  }}
                  onResponderTerminate={() => {
                    if (voiceTouchStartY.current !== null) cancelVoice();
                  }}
                  style={[styles.holdTalk, { backgroundColor: 'transparent' }]}
                >
                  <Text style={[styles.holdTalkText, { color: theme.text }]}>
                    {voicePreparing ? '正在准备…' : voiceStopping ? '正在转写…' : voiceListening ? '松手完成' : '按住说话'}
                  </Text>
                </View>
              ) : (
                <TextInput
                  accessibilityLabel="给 DSH 发送补充指令"
                  multiline
                  maxLength={32_000}
                  placeholder="发消息…"
                  placeholderTextColor={theme.textSecondary}
                  value={draft}
                  onChangeText={setDraft}
                  onFocus={() => setInputFocused(true)}
                  onBlur={() => setInputFocused(false)}
                  style={[styles.input, styles.voiceInput, { color: theme.text }]}
                />
              )}
              {!inputFocused && showSend ? (
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel="发送"
                  disabled={sendDisabled}
                  onPress={() => void send()}
                  style={({ pressed }) => [
                    styles.send,
                    {
                      backgroundColor: theme.accent,
                      opacity:
                        sendDisabled
                          ? 0.4
                          : pressed
                            ? 0.75
                            : 1,
                    },
                  ]}
                >
                  {sending || uploadingAttachments ? <ActivityIndicator color={theme.onAccent} size="small" /> : <Text style={[styles.sendText, { color: theme.onAccent }]}>↑</Text>}
                </Pressable>
              ) : !inputFocused ? (
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel="更多输入选项"
                  onPress={openMoreOptions}
                  style={({ pressed }) => [styles.voiceSwitch, pressed && styles.pressed]}
                >
                  <Text style={[styles.moreOptionsText, { color: theme.textSecondary }]}>＋</Text>
                </Pressable>
              ) : null}
              {!inputFocused && !voiceActive ? stopExecutionAction : null}
            </View>
            {inputFocused ? (
              <View style={styles.focusedComposerActions}>
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel={voiceMode ? '切换为键盘输入' : '切换为语音输入'}
                  disabled={!voiceHydrated || !voiceSettings.enabled || voicePreparing || voiceListening || voiceStopping || systemVoiceClosing}
                  onPress={() => setVoiceMode((current) => !current)}
                  style={({ pressed }) => [styles.focusedIconButton, pressed && styles.pressed]}
                >
                  <ChatIcon name={voiceMode ? 'keyboard' : 'voice'} color={theme.text} size={20} />
                </Pressable>
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel={`切换模型，当前 ${currentModelName ?? '跟随桌面默认'}`}
                  onPress={openModelSheet}
                  style={({ pressed }) => [styles.modelPicker, pressed && styles.pressed]}
                >
                  <ModelIcon selection={modelCatalog?.effective} name={currentModelName} color={theme.text} />
                  <Text numberOfLines={1} style={[styles.modelPickerText, { color: theme.text }]}>
                    {currentModelName ?? '选择模型'}
                  </Text>
                  <Text style={[styles.modelPickerChevron, { color: theme.textSecondary }]}>⌄</Text>
                </Pressable>
                <View style={styles.composerActionSpacer} />
                {!voiceActive ? stopExecutionAction : null}
                <Pressable accessibilityRole="button" accessibilityLabel="更多输入选项" onPress={openMoreOptions} style={({ pressed }) => [styles.focusedIconButton, pressed && styles.pressed]}>
                  <Text style={[styles.focusedPlus, { color: theme.text }]}>＋</Text>
                </Pressable>
                {showSend ? (
                  <Pressable
                    accessibilityRole="button"
                    accessibilityLabel="发送"
                    disabled={sendDisabled}
                    onPress={() => void send()}
                    style={({ pressed }) => [styles.send, { backgroundColor: theme.accent, opacity: sendDisabled ? 0.4 : pressed ? 0.75 : 1 }]}
                  >
                    {sending || uploadingAttachments ? <ActivityIndicator color={theme.onAccent} size="small" /> : <Text style={[styles.sendText, { color: theme.onAccent }]}>↑</Text>}
                  </Pressable>
                ) : null}
              </View>
            ) : null}
          </View>
          {!voiceMode && awaitingReply && !running ? (
            <View style={styles.composeFoot}>
              <Text style={[styles.mode, { color: theme.textSecondary }]}>
                等待桌面响应…
              </Text>
            </View>
          ) : null}
        </View>
      ) : (
        <View
          style={[
            styles.readOnly,
            styles.composerContent,
            {
              backgroundColor: theme.surface,
              borderColor: theme.border,
              paddingBottom: 10,
            },
          ]}
        >
          <View style={styles.readOnlyBody}>
            <View style={styles.readOnlyContent}>
              <Text style={[styles.readOnlyText, { color: theme.textSecondary }]}>
                {canCancel
                  ? '当前授权可停止执行，但不能发送指令。若需要发送指令，请让桌面在 DSH Connect 面板中补充对应动作。'
                  : '当前授权只允许查看。若需要发送指令或停止执行，请让桌面在 DSH Connect 面板中补充对应动作。'}
              </Text>
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={`查看会话模型，${agentPresetLabel(presetState)}`}
                onPress={openModelSheet}
                style={({ pressed }) => [styles.readOnlyModelAction, { backgroundColor: theme.surfaceMuted }, pressed && styles.pressed]}
              >
                <Text style={[styles.readOnlyModelActionText, { color: theme.accent }]}>
                  {modelCatalog ? `会话模型 · ${currentModelName}` : '查看会话模型'} · {agentPresetLabel(presetState)}
                </Text>
              </Pressable>
            </View>
            {stopExecutionAction}
          </View>
        </View>
        )}
      </View>
      {voiceActive || keyboard.visible ? null : (
        <TabBar active="sessions" onChange={changeTab} badge={pendingCount} />
      )}
      <MoreOptionsSheet
        visible={moreOptionsOpen}
        presetState={presetState}
        catalog={modelCatalog}
        refreshing={modelRefreshing}
        attachmentSlots={MAX_PROMPT_ATTACHMENTS - attachments.length}
        onPickAttachments={(source) => {
          void addAttachments(source).catch((cause: unknown) => {
            Alert.alert('无法添加附件', cause instanceof Error && cause.message ? cause.message : '无法读取所选附件，请重试。');
          });
        }}
        onClose={() => setMoreOptionsOpen(false)}
        onOpenModel={openModelSheet}
        onOpenExpert={openExpertSheet}
        expertLabel={selectedExpert?.displayName ?? null}
        expertDisabled={expertSelectionBlocked}
        expertDisabledReason={expertSelectionDisabledReason}
      />
      <ModelSheet
        visible={modelSheetOpen}
        catalog={modelCatalog}
        loading={modelLoading}
        refreshing={modelRefreshing}
        error={modelError}
        pending={modelPending}
        canSelect={canPrompt}
        onClose={() => setModelSheetOpen(false)}
        onRefresh={refreshModel}
        onSelect={(selection) => { void selectModel(selection); }}
      />
      <GeneratedExpertSheet
        visible={expertSheetOpen}
        data={generatedExperts}
        loading={generatedExpertsLoading}
        refreshing={generatedExpertsRefreshing}
        error={generatedExpertsError}
        selected={selectedExpert}
        disabled={expertSelectionBlocked}
        bottomInset={insets.bottom}
        colors={theme}
        onClose={() => setExpertSheetOpen(false)}
        onRefresh={() => { void refreshGeneratedExperts(); }}
        onSelect={setSelectedExpert}
      />
      <MessageFeedbackSheet
        draft={messageFeedback.state.status === 'unavailable' ? null : activeFeedbackDraft}
        busy={activeFeedbackDraft !== null && messageFeedback.state.busyId === activeFeedbackDraft.messageId}
        onChange={(patch) => setFeedbackDraft((current) => current ? { ...current, ...patch } : null)}
        onCancel={() => setFeedbackDraft(null)}
        onSubmit={() => {
          const draft = activeFeedbackDraft;
          if (!draft) return;
          void messageFeedback.submit(draft).then((saved) => {
            if (saved) setFeedbackDraft((current) => current === draft ? null : current);
          });
        }}
      />
      <SessionDrawer
        key={`${session?.serverUrl ?? ''}:${session?.user?.id ?? ''}:${cacheGeneration}`}
        visible={drawerOpen}
        currentSessionId={sessionId}
        currentDeviceId={deviceId}
        currentWorkspaceId={workspaceId}
        onClose={() => setDrawerOpen(false)}
        onCreateSession={openNewSession}
        onOpenSession={openDrawerSession}
      />
    </View>
  );
}

function MessageRow({
  message,
  playbackScope,
  state,
  streaming = false,
  attachmentAuth = null,
}: {
  message: MobileMessage;
  playbackScope: string;
  state?: 'sending' | 'queued';
  streaming?: boolean;
  attachmentAuth?: AttachmentAuth | null;
}) {
  const theme = useAppTheme();
  const user = message.role === 'user';
  const preview = useMemo(
    () => (user ? message.text : markdownToPlainText(message.text)),
    [message.text, user],
  );
  const imageAttachments = useMemo(
    () => (message.attachments ?? []).filter((attachment) => attachmentPreviewKind(attachment) === 'image'),
    [message.attachments],
  );
  const [viewer, setViewer] = useState<{
    readonly attachments: readonly MobileAttachment[];
    readonly index: number;
  } | null>(null);
  const openAttachment = useCallback((attachmentId: string) => {
    const attachments = message.attachments ?? [];
    const selected = attachments.find((attachment) => attachment.attachmentId === attachmentId);
    if (!selected) return;
    const previewKind = attachmentPreviewKind(selected);
    if (previewKind === 'image') {
      const index = imageAttachments.findIndex((attachment) => attachment.attachmentId === attachmentId);
      if (index >= 0) setViewer({ attachments: imageAttachments, index });
      return;
    }
    setViewer({ attachments: [selected], index: 0 });
  }, [imageAttachments, message.attachments]);

  return (
    <View style={[styles.messageRow, user && styles.messageRowUser]}>
      <View
        style={[
          styles.bubble,
          !user && styles.bubbleAssistant,
          user
            ? { backgroundColor: theme.bubbleUser }
            : { backgroundColor: theme.surface, borderColor: theme.border, borderWidth: 1, borderBottomLeftRadius: 6 },
        ]}
      >
        <CollapsibleMessageBody
          key={`${playbackScope}:message-${message.id}`}
          afterBody={
            <>
              <AttachmentGrid
                attachments={message.attachments ?? []}
                onOpen={(attachment) => openAttachment(attachment.attachmentId)}
              />
              {viewer !== null ? (
                <AttachmentViewer
                  attachments={viewer.attachments}
                  auth={attachmentAuth}
                  initialIndex={viewer.index}
                  onClose={() => setViewer(null)}
                />
              ) : null}
            </>
          }
          streaming={streaming}
          textLength={message.text.length}
          colors={{
            accent: user ? theme.onBubbleUser : theme.accent,
            textSecondary: user ? theme.onBubbleUser : theme.textSecondary,
          }}
        >
          {user ? (
            <UserMessageText
              message={message}
              color={theme.onBubbleUser}
              style={styles.bubbleText}
              streaming={streaming}
            />
          ) : (
            <MarkdownText
              streaming={streaming}
              text={message.text}
              attachments={message.attachments ?? []}
              attachmentAuth={attachmentAuth}
              onOpenAttachment={openAttachment}
            />
          )}
        </CollapsibleMessageBody>
        {state ? (
          <Text style={[styles.messageState, { color: user ? theme.onBubbleUser : theme.accent }]}>
            {state === 'sending' ? '发送中…' : '已排队'}
          </Text>
        ) : null}
        {!user ? (
          <View style={styles.messageFooter}>
            <ReadAloudButton text={preview} playbackKey={`${playbackScope}:message-${message.seq}`} />
          </View>
        ) : null}
      </View>
    </View>
  );
}

function isInjectedContext(text: string): boolean {
  const value = text.trimStart();
  return (
    value.startsWith('Time sampled while preparing') ||
    value.startsWith('Current runtime context.') ||
    value.startsWith('Browser time zone for this request') ||
    value.startsWith('Elapsed since the preceding') ||
    value.startsWith('<system-reminder>') ||
    value.startsWith('The available skill catalog changed')
  );
}

function parseScopes(value: string): string[] {
  if (!value) return [];
  try {
    const parsed: unknown = JSON.parse(value);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((item): item is string => typeof item === 'string');
  } catch {
    return [];
  }
}

function isSessionSyncUnsupported(cause: unknown): boolean {
  return cause instanceof MobileApiError && (
    cause.status === 404
    || cause.code === 'method_not_supported'
    || cause.code === 'method_not_found'
    || cause.code === 'unsupported_method'
  );
}

function single(value: string | string[] | undefined): string {
  if (Array.isArray(value)) return value[0] ?? '';
  return value ?? '';
}

const styles = StyleSheet.create({
  page: {
    flex: 1,
  },
  error: {
    marginHorizontal: 16,
    marginBottom: 6,
    borderWidth: 1,
    borderRadius: 12,
    padding: 10,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 12,
  },
  errorText: {
    flex: 1,
    fontSize: Typography.secondary,
    lineHeight: 20,
  },
  errorAction: {
    fontSize: Typography.body,
    lineHeight: 20,
    fontWeight: '700',
  },
  historyViewport: { flex: 1, minHeight: 0 },
  messages: {
    paddingHorizontal: 16,
    paddingTop: 8,
    paddingBottom: 18,
    gap: 12,
  },
  older: {
    alignSelf: 'center',
    borderWidth: 1,
    borderRadius: 999,
    paddingHorizontal: 14,
    paddingVertical: 7,
    marginBottom: 6,
  },
  olderText: {
    fontSize: Typography.body,
    lineHeight: 20,
    fontWeight: '600',
  },
  loading: {
    paddingVertical: 50,
    alignItems: 'center',
    gap: 10,
  },
  loadingText: {
    fontSize: Typography.body,
    lineHeight: 20,
  },
  empty: {
    paddingVertical: 40,
    alignItems: 'center',
    gap: 6,
  },
  emptyTitle: {
    fontSize: Typography.reading,
    lineHeight: 22,
    fontWeight: '600',
  },
  emptyCopy: {
    fontSize: Typography.body,
    lineHeight: 21,
    textAlign: 'center',
    maxWidth: 300,
  },
  truncated: {
    fontSize: Typography.caption,
    lineHeight: 18,
    textAlign: 'center',
    marginTop: 6,
  },
  messageRow: {
    flexDirection: 'row',
    justifyContent: 'flex-start',
  },
  timeDivider: {
    alignSelf: 'center',
    fontSize: Typography.caption,
    lineHeight: 17,
    marginTop: 2,
    marginBottom: 8,
    fontVariant: ['tabular-nums'],
  },
  messageRowUser: {
    justifyContent: 'flex-end',
  },
  bubble: {
    maxWidth: '80%',
    borderRadius: 20,
    paddingHorizontal: 16,
    paddingVertical: 10,
    gap: 5,
  },
  // Assistant replies own the whole message column so long Markdown does not
  // leave an empty strip on the right; user bubbles stay content-sized.
  bubbleAssistant: {
    flex: 1,
    maxWidth: '100%',
  },
  bubbleText: {
    fontSize: Typography.reading,
    lineHeight: 24,
  },
  messageFooter: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    marginTop: 6,
    minHeight: 24,
  },
  messageState: {
    fontSize: Typography.caption,
    lineHeight: 18,
    alignSelf: 'flex-end',
    opacity: 0.75,
  },
  waitingHead: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
  },
  waitingTitle: {
    flex: 1,
    fontSize: Typography.control,
    lineHeight: 21,
    fontWeight: '600',
  },
  waitingHint: {
    fontSize: Typography.secondary,
    lineHeight: 20,
  },
  waitingAction: {
    alignSelf: 'flex-start',
    paddingVertical: 4,
  },
  waitingActionText: {
    fontSize: Typography.body,
    lineHeight: 20,
    fontWeight: '700',
  },
  attachmentFailure: { fontSize: Typography.caption, paddingHorizontal: 6, paddingBottom: 6 },
  expertNotice: {
    flexDirection: 'row',
    alignItems: 'flex-start',
    gap: 10,
    borderWidth: 1,
    borderRadius: 10,
    paddingHorizontal: 10,
    paddingVertical: 8,
    marginBottom: 8,
  },
  expertNoticeText: {
    flex: 1,
    fontSize: Typography.caption,
    lineHeight: 18,
  },
  expertNoticeDismiss: {
    fontSize: Typography.caption,
    lineHeight: 18,
    fontWeight: '700',
  },
  composerDock: {
    flexDirection: 'row',
    alignItems: 'flex-end',
  },
  composerContent: {
    flex: 1,
    minWidth: 0,
  },
  voiceStopExecutionAction: {
    position: 'absolute',
    zIndex: 3,
    right: 20,
    bottom: 16,
    width: 44,
    height: 44,
  },
  composer: {
    position: 'relative',
    paddingHorizontal: 12,
    paddingTop: 8,
  },
  composeBox: {
    borderRadius: 27,
    paddingHorizontal: 8,
    paddingVertical: 6,
  },
  composeBoxFocused: {
    borderRadius: 24,
    paddingHorizontal: 12,
    paddingTop: 10,
    paddingBottom: 8,
  },
  composeBoxHidden: {
    opacity: 0,
  },
  input: {
    minHeight: 38,
    maxHeight: 120,
    fontSize: Typography.reading,
    lineHeight: 24,
    paddingHorizontal: 4,
    paddingVertical: 5,
  },
  composeFoot: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 10,
    paddingHorizontal: 8,
    paddingTop: 6,
  },
  mode: {
    fontSize: Typography.caption,
    lineHeight: 18,
  },
  send: {
    width: 38,
    height: 38,
    borderRadius: 19,
    alignItems: 'center',
    justifyContent: 'center',
  },
  sendText: {
    fontSize: 22,
    lineHeight: 24,
    fontWeight: '600',
  },
  voiceComposerRow: {
    flexDirection: 'row',
    alignItems: 'flex-end',
    gap: 8,
  },
  focusedComposerActions: {
    minHeight: 44,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 5,
    marginTop: 6,
  },
  focusedIconButton: {
    width: 38,
    height: 38,
    borderRadius: 19,
    alignItems: 'center',
    justifyContent: 'center',
  },
  focusedPlus: {
    fontSize: 28,
    lineHeight: 30,
    fontWeight: '400',
  },
  modelPicker: {
    flexShrink: 1,
    minWidth: 0,
    height: 38,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    paddingHorizontal: 4,
  },
  modelPickerText: {
    flexShrink: 1,
    fontSize: Typography.control,
    lineHeight: 21,
    fontWeight: '500',
  },
  modelPickerChevron: {
    fontSize: 18,
    lineHeight: 20,
    marginTop: -5,
  },
  composerActionSpacer: {
    flex: 1,
    minWidth: 2,
  },
  voiceSwitch: {
    width: 38,
    height: 38,
    borderRadius: 19,
    alignItems: 'center',
    justifyContent: 'center',
  },
  moreOptionsText: {
    fontSize: 24,
    lineHeight: 28,
    fontWeight: '500',
  },
  voiceInput: {
    flex: 1,
    minWidth: 0,
  },
  holdTalk: {
    flex: 1,
    minHeight: 38,
    borderRadius: 19,
    alignItems: 'center',
    justifyContent: 'center',
  },
  holdTalkText: {
    fontSize: Typography.control,
    lineHeight: 22,
    fontWeight: '600',
  },
  voiceActivePanel: {
    position: 'absolute',
    zIndex: 2,
    left: 0,
    right: 0,
    bottom: 0,
    height: 220,
    alignItems: 'center',
    paddingTop: 66,
  },
  voiceGlow: {
    position: 'absolute',
    bottom: -120,
    width: 260,
    height: 210,
    borderRadius: 130,
    transform: [{ scaleX: 1.45 }],
  },
  voiceGlowOuter: {
    bottom: -100,
    width: 300,
    height: 230,
    opacity: 0.06,
  },
  voiceGlowMiddle: {
    bottom: -110,
    width: 270,
    height: 210,
    opacity: 0.1,
  },
  voiceGlowInner: {
    width: 230,
    height: 190,
    opacity: 0.16,
  },
  voiceActiveText: {
    fontSize: Typography.control,
    lineHeight: 22,
    fontWeight: '600',
    textAlign: 'center',
  },
  voiceWave: {
    height: 34,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 5,
    marginTop: 22,
  },
  voiceWaveBar: {
    width: 4,
    borderRadius: 2,
  },
  readOnly: {
    borderTopWidth: StyleSheet.hairlineWidth,
    paddingHorizontal: 16,
    paddingTop: 12,
  },
  readOnlyBody: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 12,
  },
  readOnlyContent: {
    flex: 1,
    minWidth: 0,
  },
  readOnlyText: {
    fontSize: Typography.secondary,
    lineHeight: 20,
    textAlign: 'center',
  },
  readOnlyModelAction: {
    alignSelf: 'center',
    borderRadius: 999,
    paddingHorizontal: 14,
    paddingVertical: 7,
    marginTop: 10,
  },
  readOnlyModelActionText: {
    fontSize: Typography.body,
    lineHeight: 20,
    fontWeight: '600',
  },
  pressed: {
    opacity: 0.6,
  },
});

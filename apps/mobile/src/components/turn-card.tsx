import { useCallback, useMemo, useState } from 'react';
import { ActivityIndicator, Alert, Pressable, StyleSheet, Text, View } from 'react-native';

import { AttachmentGrid, type AttachmentAuth } from '@/components/attachment-grid';
import { AttachmentViewer } from '@/components/attachment-viewer';
import { MarkdownText } from '@/components/markdown';
import { ChatIcon } from '@/components/chat-icon';
import { Typography } from '@/constants/theme';
import { useAppTheme } from '@/hooks/use-app-theme';
import { markdownToSpeechText } from '@/lib/markdown';
import { attachmentPreviewKind } from '@/lib/attachment-preview';
import { copyReplyText } from '@/lib/clipboard';
import { ReadAloudButton } from '@/components/read-aloud-button';
import { CollapsibleMessageBody } from '@shared/components/collapsible-message-body';
import { ReplyActionBar } from '@shared/components/reply-action-bar';
import { turnHeaderLabel, turnStatusNotice } from '@shared/lib/turn-info';
import {
  processGroupOpen,
  toolStepLabel,
  turnReplyMarkdown,
  turnSpeechTargets,
  type TurnGroup,
} from '@shared/lib/turn-grouping';
import type { MobileAttachment, MobileMessage, MobileMessageFeedback, MobileMessageFeedbackRating, MobileSpeechTarget } from '@shared/types/mobile';

/**
 * DSH-aligned turn card: one turn-level process disclosure at the top and every
 * visible assistant reply rendered continuously below it (never split by tool groups).
 */
export function TurnCard({
  group,
  running,
  now,
  playbackScope,
  speechTarget,
  liveText = '',
  attachmentAuth = null,
  readAloudDisabled = false,
  feedback,
  feedbackVisible,
  feedbackDisabled,
  feedbackBusy,
  onFeedback,
  partialErrors,
  onRetryPartial,
}: {
  group: TurnGroup;
  running: boolean;
  now: number;
  playbackScope: string;
  speechTarget: Omit<MobileSpeechTarget, 'messageId'>;
  liveText?: string;
  attachmentAuth?: AttachmentAuth | null;
  readAloudDisabled?: boolean;
  feedback: MobileMessageFeedback | null;
  feedbackVisible: boolean;
  feedbackDisabled: boolean;
  feedbackBusy: boolean;
  onFeedback: (messageId: string, rating: MobileMessageFeedbackRating) => void;
  partialErrors?: ReadonlySet<number>;
  onRetryPartial?: (seq: number) => void;
}) {
  const theme = useAppTheme();
  const [processManualOpen, setProcessManualOpen] = useState<boolean | undefined>(undefined);

  const replies = group.replies;
  const replyMarkdown = useMemo(() => turnReplyMarkdown({ replies }), [replies]);
  const speechPreview = useMemo(() => markdownToSpeechText(replyMarkdown), [replyMarkdown]);
  const speechTargets = useMemo(() => turnSpeechTargets({ replies }, speechTarget), [replies, speechTarget]);
  const firstSpeechTarget = speechTargets[0];
  const closing = group.closing;
  const playbackKey = `${playbackScope}:turn-${group.key}`;

  const imageAttachments = useMemo(
    () => group.attachments.filter((attachment) => attachmentPreviewKind(attachment) === 'image'),
    [group.attachments],
  );
  const [viewer, setViewer] = useState<{
    readonly attachments: readonly MobileAttachment[];
    readonly index: number;
  } | null>(null);
  const openAttachment = useCallback((attachmentId: string) => {
    const selected = group.attachments.find((attachment) => attachment.attachmentId === attachmentId);
    if (!selected) return;
    const previewKind = attachmentPreviewKind(selected);
    if (previewKind === 'image') {
      const index = imageAttachments.findIndex((attachment) => attachment.attachmentId === attachmentId);
      if (index >= 0) setViewer({ attachments: imageAttachments, index });
      return;
    }
    setViewer({ attachments: [selected], index: 0 });
  }, [group.attachments, imageAttachments]);

  const durationMs = running
    ? now - group.startedAt
    : (group.durationMs ?? (group.endedAt - group.startedAt));
  const elapsed = elapsedLabel(Math.max(0, durationMs));
  const processSteps = group.process?.steps ?? [];
  const hasProcess = processSteps.length > 0;
  const processOpen = processGroupOpen(processManualOpen, running, true);
  const hasBody = hasProcess || group.replies.length > 0 || group.attachments.length > 0;
  const headerLabel = turnHeaderLabel({ running, startedAt: group.startedAt, endedAt: group.endedAt, durationMs: group.durationMs, endReason: group.endReason }, elapsed);
  const notice = turnStatusNotice(group);

  if (!hasBody && !liveText) return null;

  return (
    <View style={styles.card}>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={`${processOpen ? '收起' : '展开'}执行过程`}
        accessibilityState={hasProcess ? { expanded: processOpen } : undefined}
        disabled={!hasProcess}
        onPress={() => setProcessManualOpen(!processOpen)}
        style={({ pressed }) => [styles.head, pressed && hasProcess && styles.pressed]}
      >
        {running ? <ActivityIndicator color={theme.textSecondary} size="small" /> : null}
        <Text style={[styles.title, { color: theme.textSecondary }]}>{headerLabel}</Text>
        {hasProcess ? (
          <Text style={[styles.chevron, { color: theme.textSecondary, transform: [{ rotate: processOpen ? '90deg' : '0deg' }] }]}>›</Text>
        ) : null}
      </Pressable>
      {notice ? (
        <Text style={[styles.turnNotice, { color: group.endReason === 'error' ? theme.danger : theme.textSecondary }]}>
          {notice}
        </Text>
      ) : null}

      {hasProcess && processOpen ? (
        <View style={styles.groupSteps}>
          {processSteps.map((step) => (
            <StepRow key={`${step.seq}-${step.id}`} message={step} />
          ))}
        </View>
      ) : null}

      {liveText ? (
        <View style={styles.live}>
          <MarkdownText streaming text={liveText} />
        </View>
      ) : null}
      {!hasProcess && group.replies.length === 0 && !liveText && group.attachments.length === 0 ? (
        <Text style={[styles.empty, { color: theme.textSecondary }]}>正在等待执行步骤…</Text>
      ) : null}
      {replyMarkdown || group.attachments.length > 0 ? (
        <View style={styles.final}>
          <CollapsibleMessageBody
            key={`${playbackScope}:turn-${group.key}:body`}
            afterBody={
              <>
                <AttachmentGrid
                  attachments={group.attachments}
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
            streaming={running}
            textLength={replyMarkdown.length}
            colors={theme}
          >
            {replyMarkdown ? (
              <View style={styles.replies}>
                {group.replies.map((message) => (
                  <View key={`${message.seq}-${message.id}`}>
                    <MarkdownText
                      text={message.text}
                      attachments={group.attachments}
                      attachmentAuth={attachmentAuth}
                      onOpenAttachment={openAttachment}
                    />
                    {message.partialText === true ? (
                      partialErrors?.has(message.seq) ? (
                        <Pressable
                          accessibilityRole="button"
                          onPress={() => onRetryPartial?.(message.seq)}
                          style={styles.partialRow}
                        >
                          <Text style={[styles.partialHint, { color: theme.accent }]}>
                            完整正文加载失败，点此重试（当前为部分预览）
                          </Text>
                        </Pressable>
                      ) : (
                        <Text style={[styles.partialHint, { color: theme.textSecondary }]}>
                          长回复预览 · 正在加载完整正文…
                        </Text>
                      )
                    ) : null}
                  </View>
                ))}
              </View>
            ) : null}
          </CollapsibleMessageBody>
          {replyMarkdown ? (
            <ReplyActionBar
              copyText={replyMarkdown}
              copy={copyReplyText}
              elapsed={`用时 ${elapsed}`}
              feedback={feedback}
              feedbackVisible={feedbackVisible && !running && closing?.idPersistent === true}
              feedbackDisabled={feedbackDisabled}
              feedbackBusy={feedbackBusy}
              onFeedback={(rating) => {
                if (closing?.idPersistent === true) onFeedback(closing.id, rating);
              }}
              voiceButton={
                <ReadAloudButton
                  text={speechPreview}
                  playbackKey={playbackKey}
                  disabled={readAloudDisabled || !speechPreview || group.replies.some((message) => message.partialText === true)}
                  targets={!running ? speechTargets : undefined}
                  target={!running && firstSpeechTarget ? firstSpeechTarget : undefined}
                />
              }
              colors={theme}
              Icon={ChatIcon}
              notify={Alert.alert}
            />
          ) : null}
        </View>
      ) : null}
      {!replyMarkdown ? (
        <Text style={[styles.elapsed, { color: theme.textSecondary }]}>用时 {elapsed}</Text>
      ) : null}
    </View>
  );
}

function StepRow({ message }: { message: MobileMessage }) {
  const theme = useAppTheme();
  if (message.role !== 'tool') {
    return (
      <Text selectable style={[styles.narration, { color: theme.textSecondary }]}>
        {message.text}
      </Text>
    );
  }
  const failed = message.status === 'error';
  const duration = typeof message.durationMs === 'number' && message.durationMs >= 1_000
    ? `${(message.durationMs / 1_000).toFixed(1)}s`
    : '';
  return (
    <View style={styles.stepRow}>
      <View style={[styles.dot, { backgroundColor: failed ? theme.danger : theme.accentSoft }]} />
      <Text style={[styles.stepLabel, { color: failed ? theme.danger : theme.text }]} numberOfLines={1}>
        {toolStepLabel(message.toolName)}
      </Text>
      {message.summary ? (
        <Text selectable style={[styles.stepSummary, { color: theme.textSecondary }]}>
          · {message.summary}
        </Text>
      ) : null}
      {duration ? <Text style={[styles.stepTime, { color: theme.textSecondary }]}>{duration}</Text> : null}
    </View>
  );
}

function elapsedLabel(ms: number): string {
  const seconds = Math.max(0, Math.floor(ms / 1_000));
  const minutes = Math.floor(seconds / 60);
  return minutes > 0 ? `${minutes} 分 ${seconds % 60} 秒` : `${seconds} 秒`;
}

const styles = StyleSheet.create({
  card: { marginTop: 10, marginBottom: 6 },
  head: { flexDirection: 'row', alignItems: 'center', gap: 6, paddingVertical: 8, alignSelf: 'flex-start' },
  title: { fontSize: Typography.control, fontWeight: '600' },
  turnNotice: { fontSize: Typography.caption, lineHeight: 18, marginTop: 2, marginBottom: 4 },
  partialRow: { alignSelf: 'flex-start', minHeight: 28, justifyContent: 'center' },
  partialHint: { fontSize: Typography.caption, lineHeight: 18, marginTop: 4 },
  chevron: { fontSize: 17, lineHeight: 18 },
  groupSteps: { paddingBottom: 8, gap: 6 },
  elapsed: { fontSize: Typography.caption, lineHeight: 18, marginTop: 2 },
  stepRow: { flexDirection: 'row', alignItems: 'center', gap: 7, minHeight: 24 },
  dot: { width: 6, height: 6, borderRadius: 3 },
  stepLabel: { fontSize: Typography.body, fontWeight: '600' },
  stepSummary: { flex: 1, flexShrink: 1, fontSize: Typography.body },
  stepTime: { fontSize: Typography.caption, fontVariant: ['tabular-nums'] },
  narration: { fontSize: Typography.body, lineHeight: 22, paddingLeft: 13 },
  replies: { gap: 12 },
  live: { paddingTop: 2 },
  empty: { fontSize: Typography.body, paddingVertical: 4 },
  final: { paddingBottom: 2 },
  pressed: { opacity: 0.6 },
});

import { useEffect, useRef, useState, type ComponentType } from 'react';
import { ActivityIndicator, Pressable, StyleSheet, Text, View } from 'react-native';

import type { MobileMessageFeedback, MobileMessageFeedbackRating } from '../types/mobile';

export type ReplyActionIconName = 'copy' | 'check' | 'thumbUp' | 'thumbDown' | 'read' | 'play' | 'stop';
export type ReplyActionIcon = ComponentType<{ name: ReplyActionIconName; color: string; size?: number }>;
export type ReplyVoiceAction = 'start' | 'cancel' | 'pause' | 'resume' | 'stop';

const REPLY_ACTION_ICON_SIZE = 20;

type Colors = {
  textSecondary: string;
  accent: string;
  accentSoft: string;
  success: string;
};

type Props = {
  copyText: string;
  copy: (text: string) => Promise<boolean | void>;
  elapsed: string;
  feedback: MobileMessageFeedback | null;
  feedbackVisible: boolean;
  feedbackDisabled: boolean;
  feedbackBusy: boolean;
  onFeedback: (rating: MobileMessageFeedbackRating) => void;
  voiceAction: ReplyVoiceAction;
  voiceDisabled: boolean;
  onVoice: () => Promise<void>;
  colors: Colors;
  Icon: ReplyActionIcon;
  notify: (title: string, message: string) => void;
};

const VOICE_LABELS: Record<ReplyVoiceAction, string> = {
  start: '朗读回复',
  cancel: '取消朗读准备',
  pause: '暂停朗读',
  resume: '继续朗读',
  stop: '停止朗读',
};

const VOICE_HINTS: Record<ReplyVoiceAction, string> = {
  start: '朗读当前回复',
  cancel: '正在准备，点击取消',
  pause: '正在朗读，点击暂停',
  resume: '已暂停，点击继续',
  stop: '当前语音不支持暂停，点击停止',
};

/** Four equal icon controls in normal document flow; no floating action or visible voice label. */
export function ReplyActionBar({
  copyText,
  copy,
  elapsed,
  feedback,
  feedbackVisible,
  feedbackDisabled,
  feedbackBusy,
  onFeedback,
  voiceAction,
  voiceDisabled,
  onVoice,
  colors,
  Icon,
  notify,
}: Props) {
  const [copied, setCopied] = useState(false);
  const [copying, setCopying] = useState(false);
  const copyTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => () => {
    if (copyTimer.current !== null) clearTimeout(copyTimer.current);
  }, []);

  const copyReply = async (): Promise<void> => {
    if (copying) return;
    setCopying(true);
    try {
      const result = await copy(copyText);
      if (result === false) throw new Error('系统未确认写入剪贴板。');
      setCopied(true);
      if (copyTimer.current !== null) clearTimeout(copyTimer.current);
      copyTimer.current = setTimeout(() => setCopied(false), 1_500);
    } catch (error) {
      notify('复制失败', error instanceof Error && error.message ? error.message : '无法写入系统剪贴板，请稍后重试。');
    } finally {
      setCopying(false);
    }
  };

  const runVoice = (): void => {
    void onVoice().catch((error: unknown) => {
      notify('语音播报失败', error instanceof Error ? error.message : '请稍后重试。');
    });
  };

  return (
    <View style={styles.row}>
      <Action
        label={copied ? '已复制回复' : '复制回复'}
        hint="仅复制最终回复正文"
        disabled={copying}
        onPress={() => { void copyReply(); }}
      >
        <Icon name={copied ? 'check' : 'copy'} color={copied ? colors.success : colors.textSecondary} size={REPLY_ACTION_ICON_SIZE} />
      </Action>
      {feedbackVisible ? (
        <>
          <Action
            label={feedback?.rating === 'positive' ? '撤销点赞' : '点赞回复'}
            hint={feedbackDisabled ? '正在读取或提交评价，请稍候' : feedback?.rating === 'positive' ? '再次点击撤销点赞' : '打开点赞评价表单'}
            selected={feedback?.rating === 'positive'}
            disabled={feedbackDisabled}
            busy={feedbackBusy}
            colors={colors}
            onPress={() => onFeedback('positive')}
          >
            <Icon name="thumbUp" color={feedback?.rating === 'positive' ? colors.accent : colors.textSecondary} size={REPLY_ACTION_ICON_SIZE} />
          </Action>
          <Action
            label={feedback?.rating === 'negative' ? '撤销点踩' : '点踩回复'}
            hint={feedbackDisabled ? '正在读取或提交评价，请稍候' : feedback?.rating === 'negative' ? '再次点击撤销点踩' : '打开点踩评价表单'}
            selected={feedback?.rating === 'negative'}
            disabled={feedbackDisabled}
            busy={feedbackBusy}
            colors={colors}
            onPress={() => onFeedback('negative')}
          >
            <Icon name="thumbDown" color={feedback?.rating === 'negative' ? colors.accent : colors.textSecondary} size={REPLY_ACTION_ICON_SIZE} />
          </Action>
        </>
      ) : null}
      <Action
        label={VOICE_LABELS[voiceAction]}
        hint={VOICE_HINTS[voiceAction]}
        disabled={voiceDisabled}
        busy={voiceAction === 'cancel'}
        selected={voiceAction !== 'start'}
        colors={colors}
        onPress={runVoice}
      >
        {voiceAction === 'cancel' ? (
          <ActivityIndicator color={colors.accent} size={16} />
        ) : voiceAction === 'pause' ? (
          <VoiceWave color={colors.accent} />
        ) : voiceAction === 'resume' ? (
          <Icon name="play" color={colors.accent} size={17} />
        ) : voiceAction === 'stop' ? (
          <Icon name="stop" color={colors.accent} size={16} />
        ) : (
          <Icon name="read" color={colors.textSecondary} size={REPLY_ACTION_ICON_SIZE} />
        )}
      </Action>
      <Text style={[styles.elapsed, { color: colors.textSecondary }]}>{elapsed}</Text>
    </View>
  );
}

function Action({
  label,
  hint,
  disabled = false,
  busy = false,
  selected = false,
  colors,
  onPress,
  children,
}: {
  label: string;
  hint: string;
  disabled?: boolean;
  busy?: boolean;
  selected?: boolean;
  colors?: Colors;
  onPress: () => void;
  children: React.ReactNode;
}) {
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={label}
      accessibilityHint={hint}
      accessibilityState={{ disabled, busy, selected }}
      disabled={disabled}
      hitSlop={4}
      onPress={onPress}
      style={({ pressed }) => [
        styles.action,
        selected && { backgroundColor: colors?.accentSoft },
        (pressed || disabled) && styles.pressed,
      ]}
    >
      {children}
    </Pressable>
  );
}

/** WorkBuddy-style four-bar waveform; it is an icon, not a widened text button. */
export function VoiceWave({ color }: { color: string }) {
  return (
    <View style={styles.wave} accessibilityElementsHidden importantForAccessibility="no-hide-descendants">
      {[7, 14, 10, 17].map((height, index) => (
        <View key={`${height}-${index}`} style={[styles.waveBar, { height, backgroundColor: color }]} />
      ))}
    </View>
  );
}

// 36pt visuals + 4pt hitSlop + 8pt gaps create non-overlapping 44pt touch targets.
const styles = StyleSheet.create({
  row: { flexDirection: 'row', alignItems: 'center', gap: 8, minHeight: 40, marginTop: 4 },
  action: { width: 36, height: 36, borderRadius: 8, alignItems: 'center', justifyContent: 'center' },
  pressed: { opacity: 0.45 },
  elapsed: { marginLeft: 'auto', paddingLeft: 8, fontSize: 12, lineHeight: 18, fontVariant: ['tabular-nums'] },
  wave: { height: 18, flexDirection: 'row', alignItems: 'center', gap: 2 },
  waveBar: { width: 2, borderRadius: 1 },
});

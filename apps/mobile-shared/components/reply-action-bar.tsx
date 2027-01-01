import { useEffect, useRef, useState, type ComponentType } from 'react';
import { Pressable, StyleSheet, Text, View } from 'react-native';

import type { MobileMessageFeedback, MobileMessageFeedbackRating } from '../types/mobile';

export type ReplyActionIconName = 'copy' | 'check' | 'thumbUp' | 'thumbDown' | 'read' | 'play' | 'stop';
export type ReplyActionIcon = ComponentType<{ name: ReplyActionIconName; color: string; size?: number }>;

const REPLY_ACTION_ICON_SIZE = 16;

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
  voiceButton: React.ReactNode;
  colors: Colors;
  Icon: ReplyActionIcon;
  notify: (title: string, message: string) => void;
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
  voiceButton,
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
      {voiceButton}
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

// 36pt visuals + 4pt hitSlop + 8pt gaps create non-overlapping 44pt touch targets.
const styles = StyleSheet.create({
  row: { flexDirection: 'row', alignItems: 'center', gap: 8, minHeight: 40, marginTop: 4 },
  action: { width: 36, height: 36, borderRadius: 8, alignItems: 'center', justifyContent: 'center' },
  pressed: { opacity: 0.45 },
  elapsed: { marginLeft: 'auto', paddingLeft: 8, fontSize: 12, lineHeight: 18, fontVariant: ['tabular-nums'] },
});

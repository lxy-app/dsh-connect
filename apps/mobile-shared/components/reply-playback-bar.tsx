import { useState } from 'react';
import { ActivityIndicator, Pressable, StyleSheet, Text, View } from 'react-native';

import type { VoicePlaybackStatus } from '../lib/voice-playback';

type Colors = {
  surface: string;
  border: string;
  text: string;
  textSecondary: string;
  accent: string;
  accentSoft: string;
};

type Props = {
  status: VoicePlaybackStatus;
  canPause: boolean;
  colors: Colors;
  onPause: () => Promise<void>;
  onResume: () => Promise<void>;
  onStop: () => Promise<void>;
  onLocate: () => void;
  notify: (title: string, message: string) => void;
};

/** A normal-flow control above the composer; it never covers chat messages. */
export function ReplyPlaybackBar({
  status,
  canPause,
  colors,
  onPause,
  onResume,
  onStop,
  onLocate,
  notify,
}: Props) {
  const [busy, setBusy] = useState(false);
  const run = (operation: () => Promise<void>): void => {
    if (busy) return;
    setBusy(true);
    void operation()
      .catch((error: unknown) => notify('语音控制失败', error instanceof Error ? error.message : '请稍后重试。'))
      .finally(() => setBusy(false));
  };
  const statusText = status === 'preparing' ? '正在准备朗读' : status === 'paused' ? '朗读已暂停' : '正在朗读回复';
  return (
    <View accessibilityLiveRegion="polite" style={[styles.bar, { backgroundColor: colors.surface, borderColor: colors.border }]}>
      <View style={styles.copy}>
        {status === 'preparing' ? <ActivityIndicator size="small" color={colors.accent} /> : null}
        <Text style={[styles.status, { color: colors.text }]}>{statusText}</Text>
      </View>
      <Control label="定位到正在朗读的回复" shortLabel="定位" colors={colors} disabled={busy} onPress={onLocate} />
      {status === 'playing' && canPause ? (
        <Control label="暂停朗读" shortLabel="暂停" colors={colors} disabled={busy} onPress={() => run(onPause)} />
      ) : null}
      {status === 'paused' ? (
        <Control label="继续朗读" shortLabel="继续" colors={colors} disabled={busy} onPress={() => run(onResume)} />
      ) : null}
      <Control
        label={status === 'preparing' ? '取消朗读准备' : '停止朗读'}
        shortLabel="停止"
        colors={colors}
        disabled={busy}
        onPress={() => run(onStop)}
      />
    </View>
  );
}

function Control({
  label,
  shortLabel,
  colors,
  disabled,
  onPress,
}: {
  label: string;
  shortLabel: string;
  colors: Colors;
  disabled: boolean;
  onPress: () => void;
}) {
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={label}
      accessibilityState={{ disabled }}
      disabled={disabled}
      onPress={onPress}
      style={({ pressed }) => [styles.control, { backgroundColor: colors.accentSoft }, (pressed || disabled) && styles.pressed]}
    >
      <Text style={[styles.controlText, { color: colors.accent }]}>{shortLabel}</Text>
    </Pressable>
  );
}

const styles = StyleSheet.create({
  bar: { marginHorizontal: 12, marginBottom: 6, borderWidth: StyleSheet.hairlineWidth, borderRadius: 12, paddingHorizontal: 10, paddingVertical: 7, flexDirection: 'row', alignItems: 'center', flexWrap: 'wrap', gap: 7 },
  copy: { flex: 1, minWidth: 100, flexDirection: 'row', alignItems: 'center', gap: 7 },
  status: { fontSize: 13, lineHeight: 19, fontWeight: '600' },
  control: { minHeight: 30, borderRadius: 8, paddingHorizontal: 9, alignItems: 'center', justifyContent: 'center' },
  controlText: { fontSize: 13, lineHeight: 18, fontWeight: '600' },
  pressed: { opacity: 0.45 },
});

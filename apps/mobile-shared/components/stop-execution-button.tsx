import type { ComponentType } from 'react';
import { ActivityIndicator, Pressable, StyleSheet } from 'react-native';

type StopIcon = ComponentType<{ name: 'stop'; color: string; size?: number }>;

export function StopExecutionButton({ Icon, colors, busy, onPress }: {
  Icon: StopIcon;
  colors: { accent: string; onAccent: string };
  busy: boolean;
  onPress: () => void;
}) {
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={busy ? '正在停止当前执行' : '停止当前执行'}
      accessibilityHint="仅取消当前会话的当前 Turn，不删除会话或已生成内容"
      accessibilityState={{ disabled: busy, busy }}
      disabled={busy}
      onPress={onPress}
      style={({ pressed }) => [
        styles.button,
        { backgroundColor: colors.accent },
        pressed && styles.pressed,
      ]}
    >
      {busy ? <ActivityIndicator color={colors.onAccent} size="small" /> : <Icon name="stop" color={colors.onAccent} size={18} />}
    </Pressable>
  );
}

const styles = StyleSheet.create({
  button: {
    width: 44,
    height: 44,
    flexShrink: 0,
    borderRadius: 22,
    alignItems: 'center',
    justifyContent: 'center',
  },
  pressed: {
    opacity: 0.6,
  },
});

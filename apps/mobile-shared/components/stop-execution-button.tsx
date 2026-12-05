import type { ComponentType } from 'react';
import { ActivityIndicator, Pressable, StyleSheet } from 'react-native';

type StopIcon = ComponentType<{ name: 'stop'; color: string; size?: number }>;

export function StopExecutionButton({ Icon, colors, busy, onPress }: {
  Icon: StopIcon;
  colors: { danger: string; dangerSoft: string };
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
        { borderColor: colors.danger, backgroundColor: colors.dangerSoft },
        pressed && styles.pressed,
      ]}
    >
      {busy ? <ActivityIndicator color={colors.danger} size="small" /> : <Icon name="stop" color={colors.danger} size={18} />}
    </Pressable>
  );
}

const styles = StyleSheet.create({
  button: {
    width: 44,
    height: 44,
    flexShrink: 0,
    borderWidth: 1,
    borderRadius: 22,
    alignItems: 'center',
    justifyContent: 'center',
  },
  pressed: {
    opacity: 0.6,
  },
});

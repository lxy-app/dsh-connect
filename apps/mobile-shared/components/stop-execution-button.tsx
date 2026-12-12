import { ActivityIndicator, Pressable, StyleSheet, View } from 'react-native';

export function StopExecutionButton({ colors, busy, onPress }: {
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
      {busy ? (
        <ActivityIndicator color={colors.onAccent} size="small" />
      ) : (
        <View style={[styles.stopSquare, { backgroundColor: colors.onAccent }]} />
      )}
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
  stopSquare: {
    width: 14,
    height: 14,
    borderRadius: 2,
  },
  pressed: {
    opacity: 0.6,
  },
});

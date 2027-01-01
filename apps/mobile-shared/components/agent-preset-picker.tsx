import { Pressable, StyleSheet, Text, View } from 'react-native';

import type { MobileAgentPreset } from '../types/mobile';

type Props = {
  value: MobileAgentPreset | undefined;
  disabled: boolean;
  onChange: (value: MobileAgentPreset | undefined) => void;
  colors: { surface: string; border: string; accent: string; accentSoft: string; text: string; textSecondary: string };
};

const options: { label: string; description: string; value: MobileAgentPreset | undefined }[] = [
  { label: '跟随桌面默认', description: '由桌面当前配置决定，不指定会话模式', value: undefined },
  { label: '智能体模式', description: '使用智能体 Agent 预设（DSH 默认）；仍受桌面授权和审批约束', value: 'ptc' },
  { label: '传统模式', description: '使用传统 Agent 预设（原标准模式，DSH 0.4.1 起默认隐藏）', value: 'standard' },
];

/** Mode is independent of the model picker; undefined is intentionally omitted from create. */
export function AgentPresetPicker({ value, disabled, onChange, colors }: Props) {
  return (
    <View style={[styles.card, { backgroundColor: colors.surface, borderColor: colors.border }]}>
      {options.map((option, index) => {
        const selected = value === option.value;
        return (
          <Pressable
            key={option.value ?? 'desktop-default'}
            accessibilityRole="radio"
            accessibilityLabel={option.label}
            accessibilityState={{ selected, disabled }}
            disabled={disabled}
            onPress={() => onChange(option.value)}
            style={({ pressed }) => [styles.row, index > 0 && { borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: colors.border }, pressed && styles.pressed]}
          >
            <View style={[styles.radio, { borderColor: selected ? colors.accent : colors.border }]}>
              {selected ? <View style={[styles.radioFill, { backgroundColor: colors.accent }]} /> : null}
            </View>
            <View style={styles.copy}>
              <Text style={[styles.title, { color: colors.text }]}>{option.label}</Text>
              <Text style={[styles.description, { color: colors.textSecondary }]}>{option.description}</Text>
            </View>
          </Pressable>
        );
      })}
    </View>
  );
}

const styles = StyleSheet.create({
  card: { borderWidth: 1, borderRadius: 14, overflow: 'hidden' },
  row: { flexDirection: 'row', alignItems: 'center', paddingHorizontal: 16, paddingVertical: 12, gap: 12 },
  radio: { width: 20, height: 20, borderRadius: 10, borderWidth: 1.5, alignItems: 'center', justifyContent: 'center' },
  radioFill: { width: 10, height: 10, borderRadius: 5 },
  copy: { flex: 1 },
  title: { fontSize: 15, fontWeight: '600' },
  description: { marginTop: 3, fontSize: 12 },
  pressed: { opacity: 0.7 },
});

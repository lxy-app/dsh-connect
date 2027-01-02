import { StyleSheet, Text, View } from 'react-native';

export type AgentPresetBadgeProps = {
  /** The preset value from the server, or undefined when not yet loaded. */
  preset: 'standard' | 'cordis' | 'ptc' | undefined;
  /** Whether the preset query has completed (successfully or not). */
  loaded: boolean;
  colors: {
    accentSoft: string;
    accent: string;
    surfaceMuted: string;
    textSecondary: string;
  };
};

/**
 * Displays the current session's agent preset mode in the input options sheet.
 *
 * - ready + ptc      → "智能体模式"
 * - ready + standard → "传统模式"
 * - ready + cordis   → "传统模式"（DSH 0.4.1 起 cordis 是 standard 的别名）
 * - unknown / error  → "模式未获取"
 * - loading          → "模式未获取" (same neutral style)
 */
export function agentPresetLabel({ preset, loaded }: Pick<AgentPresetBadgeProps, 'preset' | 'loaded'>) {
  return loaded && preset === 'ptc'
    ? '智能体模式'
    : loaded && (preset === 'standard' || preset === 'cordis')
      ? '传统模式'
      : '模式未获取';
}

export function AgentPresetBadge({ preset, loaded, colors }: AgentPresetBadgeProps) {
  const label = agentPresetLabel({ preset, loaded });
  const isKnown = label !== '模式未获取';
  const backgroundColor = isKnown ? colors.accentSoft : colors.surfaceMuted;
  const textColor = isKnown ? colors.accent : colors.textSecondary;

  return (
    <View style={[styles.badge, { backgroundColor }]}>
      <Text style={[styles.label, { color: textColor }]}>{label}</Text>
    </View>
  );
}

const styles = StyleSheet.create({
  badge: {
    borderRadius: 999,
    paddingHorizontal: 9,
    paddingVertical: 3,
    alignSelf: 'center',
  },
  label: {
    fontSize: 11,
    lineHeight: 18,
    fontWeight: '600',
  },
});

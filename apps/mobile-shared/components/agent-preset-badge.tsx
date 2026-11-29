import { StyleSheet, Text, View } from 'react-native';

export type AgentPresetBadgeProps = {
  /** The preset value from the server, or undefined when not yet loaded. */
  preset: 'standard' | 'cordis' | undefined;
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
 * Displays the current session's agent preset mode in the header.
 *
 * - ready + standard → "标准模式"
 * - ready + cordis   → "创作模式"
 * - unknown / error  → "模式未获取"
 * - loading          → "模式未获取" (same neutral style)
 */
export function AgentPresetBadge({ preset, loaded, colors }: AgentPresetBadgeProps) {
  const label = loaded && preset === 'standard'
    ? '标准模式'
    : loaded && preset === 'cordis'
      ? '创作模式'
      : '模式未获取';

  const isKnown = loaded && (preset === 'standard' || preset === 'cordis');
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
    alignSelf: 'flex-start',
  },
  label: {
    fontSize: 11,
    lineHeight: 18,
    fontWeight: '600',
  },
});

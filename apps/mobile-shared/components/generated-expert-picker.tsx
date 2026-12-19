import { useMemo, useState } from 'react';
import {
  ActivityIndicator,
  Modal,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  View,
} from 'react-native';

import { filterGeneratedExperts } from '../lib/generated-expert';
import type { MobileGeneratedExpert, MobileGeneratedExpertList } from '../types/mobile';

export type GeneratedExpertColors = {
  surface: string;
  surfaceMuted: string;
  border: string;
  accent: string;
  accentSoft: string;
  onAccent: string;
  text: string;
  textSecondary: string;
  warning: string;
  warningSoft: string;
  danger: string;
};

/** Per-message expert selection chip shown above the composer. */
export function GeneratedExpertChip({
  label,
  disabled,
  colors,
  onPress,
  onRemove,
}: {
  label: string;
  disabled?: boolean;
  colors: GeneratedExpertColors;
  onPress: () => void;
  onRemove: () => void;
}) {
  return (
    <View style={[styles.chip, { backgroundColor: colors.accentSoft, borderColor: colors.border }]}>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={`更换专家，当前${label}`}
        disabled={disabled}
        onPress={onPress}
        style={[styles.chipMain, disabled && styles.disabled]}
      >
        <Text numberOfLines={1} style={[styles.chipText, { color: colors.accent }]}>{label}</Text>
      </Pressable>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel="移除专家"
        disabled={disabled}
        hitSlop={8}
        onPress={onRemove}
        style={[styles.chipRemove, disabled && styles.disabled]}
      >
        <Text style={[styles.chipRemoveText, { color: colors.accent }]}>×</Text>
      </Pressable>
    </View>
  );
}

/** Visible composer entry for sessions without a selected expert. */
export function GeneratedExpertButton({
  disabled,
  colors,
  onPress,
}: {
  disabled?: boolean;
  colors: GeneratedExpertColors;
  onPress: () => void;
}) {
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel="选择专家"
      accessibilityState={{ disabled: disabled === true }}
      disabled={disabled}
      onPress={onPress}
      style={({ pressed }) => [
        styles.entry,
        { borderColor: colors.border, backgroundColor: colors.surface, opacity: disabled ? 0.45 : pressed ? 0.75 : 1 },
      ]}
    >
      <Text style={[styles.entryText, { color: colors.accent }]}>＋ 专家</Text>
    </Pressable>
  );
}

/** Modal directory picker for one message. It never edits the selected draft text. */
export function GeneratedExpertSheet({
  visible,
  data,
  loading,
  refreshing,
  error,
  selected,
  disabled,
  bottomInset,
  colors,
  onClose,
  onRefresh,
  onSelect,
}: {
  visible: boolean;
  data: MobileGeneratedExpertList | null;
  loading: boolean;
  refreshing: boolean;
  error: string | null;
  selected: MobileGeneratedExpert | null;
  disabled?: boolean;
  bottomInset: number;
  colors: GeneratedExpertColors;
  onClose: () => void;
  onRefresh: () => void;
  onSelect: (expert: MobileGeneratedExpert | null) => void;
}) {
  const [query, setQuery] = useState('');
  const close = () => {
    setQuery('');
    onClose();
  };
  const experts = data?.experts ?? [];
  const visibleExperts = useMemo(() => filterGeneratedExperts(experts, query), [experts, query]);
  const select = (expert: MobileGeneratedExpert | null) => {
    if (disabled) return;
    onSelect(expert);
    close();
  };

  return (
    <Modal visible={visible} transparent animationType="fade" onRequestClose={close}>
      <View style={styles.overlay}>
        <Pressable accessibilityLabel="关闭专家选择" style={styles.backdrop} onPress={close} />
        <View style={[styles.sheet, { backgroundColor: colors.surface, paddingBottom: Math.max(bottomInset, 10) }]}>
          <View style={[styles.handle, { backgroundColor: colors.border }]} />
          <View style={styles.heading}>
            <View style={styles.headingCopy}>
              <Text style={[styles.title, { color: colors.text }]}>选择专家</Text>
              <Text style={[styles.subtitle, { color: colors.textSecondary }]}>仅对当前消息生效，不切换会话身份</Text>
            </View>
            {refreshing ? <ActivityIndicator color={colors.accent} size="small" /> : null}
          </View>
          <View style={[styles.info, { backgroundColor: colors.surfaceMuted }]}>
            <Text style={[styles.infoText, { color: colors.textSecondary }]}>
              发送前会再次核对专家版本；校验失败时保留草稿和附件，不会按普通助手下发。
            </Text>
          </View>
          {disabled ? (
            <View style={[styles.notice, { backgroundColor: colors.warningSoft }]}>
              <Text style={[styles.noticeText, { color: colors.warning }]}>当前正在发送或执行，完成后再选择专家。</Text>
            </View>
          ) : null}
          {error ? (
            <View style={[styles.errorRow, { borderColor: colors.danger }]}>
              <Text style={[styles.errorText, { color: colors.danger }]}>{error}</Text>
              <Pressable accessibilityRole="button" onPress={onRefresh}>
                <Text style={[styles.retry, { color: colors.accent }]}>重试</Text>
              </Pressable>
            </View>
          ) : null}
          <TextInput
            accessibilityLabel="搜索本机专家"
            editable={!disabled}
            onChangeText={setQuery}
            placeholder="搜索名称、职业或描述"
            placeholderTextColor={colors.textSecondary}
            style={[styles.search, { backgroundColor: colors.surfaceMuted, borderColor: colors.border, color: colors.text }]}
            value={query}
          />
          {loading && !data ? (
            <View style={styles.centerState}>
              <ActivityIndicator color={colors.accent} />
              <Text style={[styles.stateText, { color: colors.textSecondary }]}>正在读取桌面本机专家…</Text>
            </View>
          ) : null}
          {!loading && !data && !error ? (
            <View style={styles.centerState}>
              <Text style={[styles.stateText, { color: colors.textSecondary }]}>暂时没有读取到本机专家。</Text>
            </View>
          ) : null}
          {data ? (
            <ScrollView style={styles.list} contentContainerStyle={styles.listContent} keyboardShouldPersistTaps="handled">
              {data.unavailableCount > 0 ? (
                <View style={[styles.notice, { backgroundColor: colors.warningSoft }]}>
                  <Text style={[styles.noticeText, { color: colors.warning }]}>
                    本机有 {data.unavailableCount} 个专家条目不可用，请到桌面「AI 资产」核对。
                  </Text>
                </View>
              ) : null}
              <Pressable
                accessibilityRole="radio"
                accessibilityLabel="不使用专家"
                accessibilityState={{ selected: selected === null, disabled }}
                disabled={disabled}
                onPress={() => select(null)}
                style={({ pressed }) => [
                  styles.row,
                  { backgroundColor: selected === null ? colors.accentSoft : pressed ? colors.surfaceMuted : 'transparent' },
                  disabled && styles.disabled,
                ]}
              >
                <View style={[styles.radio, { borderColor: selected === null ? colors.accent : colors.border }]}>
                  {selected === null ? <View style={[styles.radioFill, { backgroundColor: colors.accent }]} /> : null}
                </View>
                <View style={styles.copy}>
                  <Text style={[styles.rowTitle, { color: colors.text }]}>不使用专家</Text>
                  <Text style={[styles.rowMeta, { color: colors.textSecondary }]}>按普通助手发送</Text>
                </View>
              </Pressable>
              {visibleExperts.map((expert) => {
                const active = selected !== null && selected.name === expert.name && selected.revision === expert.revision;
                const initial = Array.from(expert.displayName.trim())[0]?.toUpperCase() ?? '◆';
                return (
                  <Pressable
                    key={expert.name}
                    accessibilityRole="radio"
                    accessibilityLabel={`选择专家 ${expert.displayName}`}
                    accessibilityState={{ selected: active, disabled }}
                    disabled={disabled}
                    onPress={() => select(expert)}
                    style={({ pressed }) => [
                      styles.row,
                      { backgroundColor: active ? colors.accentSoft : pressed ? colors.surfaceMuted : 'transparent' },
                      disabled && styles.disabled,
                    ]}
                  >
                    <View style={[styles.avatar, { backgroundColor: colors.accentSoft }]}>
                      <Text style={[styles.avatarText, { color: colors.accent }]}>{initial}</Text>
                    </View>
                    <View style={styles.copy}>
                      <Text numberOfLines={1} style={[styles.rowTitle, { color: colors.text }]}>{expert.displayName}</Text>
                      <Text numberOfLines={2} style={[styles.rowMeta, { color: colors.textSecondary }]}>
                        {expert.profession} · {expert.description}
                      </Text>
                    </View>
                    {active ? <Text style={[styles.check, { color: colors.accent }]}>✓</Text> : null}
                  </Pressable>
                );
              })}
              {experts.length === 0 && !loading ? (
                <View style={styles.centerState}>
                  <Text style={[styles.stateText, { color: colors.textSecondary }]}>
                    还没有可用的本机专家；请先在桌面「AI 资产」中创建。
                  </Text>
                </View>
              ) : null}
              {experts.length > 0 && visibleExperts.length === 0 ? (
                <View style={styles.centerState}>
                  <Text style={[styles.stateText, { color: colors.textSecondary }]}>没有匹配的专家</Text>
                </View>
              ) : null}
            </ScrollView>
          ) : null}
          <Pressable accessibilityRole="button" onPress={close} style={[styles.done, { backgroundColor: colors.accent }]}>
            <Text style={[styles.doneText, { color: colors.onAccent }]}>完成</Text>
          </Pressable>
        </View>
      </View>
    </Modal>
  );
}

const styles = StyleSheet.create({
  overlay: { flex: 1, justifyContent: 'flex-end', backgroundColor: 'rgba(0,0,0,0.42)' },
  backdrop: { position: 'absolute', top: 0, right: 0, bottom: 0, left: 0 },
  sheet: { maxHeight: '88%', borderTopLeftRadius: 22, borderTopRightRadius: 22, paddingHorizontal: 16, paddingTop: 10 },
  handle: { alignSelf: 'center', width: 38, height: 4, borderRadius: 2, marginBottom: 12 },
  heading: { flexDirection: 'row', alignItems: 'center', gap: 12, marginBottom: 10 },
  headingCopy: { flex: 1 },
  title: { fontSize: 18, lineHeight: 24, fontWeight: '700' },
  subtitle: { fontSize: 12, lineHeight: 18, marginTop: 2 },
  info: { borderRadius: 10, paddingHorizontal: 11, paddingVertical: 9, marginBottom: 10 },
  infoText: { fontSize: 12, lineHeight: 18 },
  notice: { borderRadius: 10, paddingHorizontal: 11, paddingVertical: 9, marginBottom: 10 },
  noticeText: { fontSize: 12, lineHeight: 18 },
  errorRow: { borderWidth: 1, borderRadius: 10, padding: 10, marginBottom: 10, flexDirection: 'row', alignItems: 'center', gap: 10 },
  errorText: { flex: 1, fontSize: 13, lineHeight: 19 },
  retry: { fontSize: 14, lineHeight: 20, fontWeight: '700' },
  search: { borderWidth: 1, borderRadius: 11, paddingHorizontal: 12, paddingVertical: 9, fontSize: 15, marginBottom: 8 },
  list: { flexGrow: 0, flexShrink: 1 },
  listContent: { paddingBottom: 8, gap: 2 },
  row: { minHeight: 58, borderRadius: 12, paddingHorizontal: 8, paddingVertical: 8, flexDirection: 'row', alignItems: 'center', gap: 10 },
  radio: { width: 18, height: 18, borderRadius: 9, borderWidth: 1.5, alignItems: 'center', justifyContent: 'center' },
  radioFill: { width: 9, height: 9, borderRadius: 5 },
  avatar: { width: 40, height: 40, borderRadius: 12, alignItems: 'center', justifyContent: 'center' },
  avatarText: { fontSize: 16, fontWeight: '700' },
  copy: { flex: 1, gap: 3 },
  rowTitle: { fontSize: 15, lineHeight: 21, fontWeight: '600' },
  rowMeta: { fontSize: 12, lineHeight: 17 },
  check: { fontSize: 18, lineHeight: 22, fontWeight: '700' },
  centerState: { alignItems: 'center', justifyContent: 'center', paddingVertical: 28, gap: 10 },
  stateText: { fontSize: 13, lineHeight: 20, textAlign: 'center' },
  done: { borderRadius: 12, alignItems: 'center', justifyContent: 'center', minHeight: 46, marginTop: 8 },
  doneText: { fontSize: 15, fontWeight: '700' },
  chip: { alignSelf: 'flex-start', flexDirection: 'row', alignItems: 'center', borderWidth: 1, borderRadius: 999, paddingLeft: 10, marginBottom: 6 },
  entry: { alignSelf: 'flex-start', borderWidth: 1, borderRadius: 999, paddingHorizontal: 10, paddingVertical: 6, marginBottom: 6 },
  entryText: { fontSize: 12, lineHeight: 17, fontWeight: '600' },
  chipMain: { paddingVertical: 6, paddingRight: 4, maxWidth: 260 },
  chipText: { fontSize: 12, lineHeight: 17, fontWeight: '600' },
  chipRemove: { paddingHorizontal: 8, paddingVertical: 4 },
  chipRemoveText: { fontSize: 16, lineHeight: 20, fontWeight: '600' },
  disabled: { opacity: 0.45 },
});

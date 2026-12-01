import { ActivityIndicator, Pressable, ScrollView, StyleSheet, Text, TextInput, View } from 'react-native';

import { MESSAGE_FEEDBACK_CATEGORIES, type MessageFeedbackDraft } from '../lib/message-feedback';
import type { MobileMessageFeedbackCategory } from '../types/mobile';

type Colors = {
  surface: string;
  surfaceMuted: string;
  text: string;
  textSecondary: string;
  border: string;
  accent: string;
  accentSoft: string;
  onAccent: string;
};

type Props = {
  draft: MessageFeedbackDraft;
  busy: boolean;
  colors: Colors;
  bottomInset: number;
  expanded?: boolean;
  onChange: (patch: Partial<Pick<MessageFeedbackDraft, 'category' | 'note'>>) => void;
  onCancel: () => void;
  onSubmit: () => void;
};

/** Modal-free form body; each runtime shell owns presentation and safe areas. */
export function MessageFeedbackForm({
  draft,
  busy,
  colors,
  bottomInset,
  expanded = false,
  onChange,
  onCancel,
  onSubmit,
}: Props) {
  const selectCategory = (category: MobileMessageFeedbackCategory): void => {
    if (busy) return;
    onChange({ category: draft.category === category ? undefined : category });
  };
  return (
    <View style={[styles.content, expanded && styles.expandedContent, { backgroundColor: colors.surface, paddingBottom: Math.max(12, bottomInset) }]}>
      <View style={[styles.handle, { backgroundColor: colors.border }]} />
      <Text style={[styles.title, { color: colors.text }]}>{draft.rating === 'positive' ? '点赞这条回复' : '点踩这条回复'}</Text>
      <Text style={[styles.logNotice, { color: colors.textSecondary }]}>提交内容会包括当前对话日志</Text>
      <ScrollView style={styles.scroll} contentContainerStyle={styles.scrollContent} keyboardShouldPersistTaps="handled">
        <Text style={[styles.sectionTitle, { color: colors.text }]}>选择分类（可选）</Text>
        <View style={styles.categories}>
          {MESSAGE_FEEDBACK_CATEGORIES.map((category) => {
            const selected = draft.category === category.id;
            return (
              <Pressable
                key={category.id}
                accessibilityRole="radio"
                accessibilityLabel={category.label}
                accessibilityHint="再次点击可取消选择"
                accessibilityState={{ checked: selected, disabled: busy }}
                disabled={busy}
                onPress={() => selectCategory(category.id)}
                style={({ pressed }) => [
                  styles.category,
                  { borderColor: selected ? colors.accent : colors.border, backgroundColor: selected ? colors.accentSoft : colors.surface },
                  (pressed || busy) && styles.pressed,
                ]}
              >
                <Text style={[styles.categoryText, { color: selected ? colors.accent : colors.text }]}>{category.label}</Text>
              </Pressable>
            );
          })}
        </View>
        <Text style={[styles.sectionTitle, { color: colors.text }]}>详情（选填）</Text>
        <TextInput
          accessibilityLabel="评价详情，选填"
          multiline
          editable={!busy}
          value={draft.note}
          onChangeText={(note) => onChange({ note })}
          placeholder="补充具体体验或问题"
          placeholderTextColor={colors.textSecondary}
          style={[styles.note, { color: colors.text, borderColor: colors.border, backgroundColor: colors.surfaceMuted }]}
          textAlignVertical="top"
        />
      </ScrollView>
      <View style={styles.footer}>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel="取消评价"
          accessibilityState={{ disabled: busy }}
          disabled={busy}
          onPress={onCancel}
          style={({ pressed }) => [styles.button, styles.cancel, { borderColor: colors.border }, (pressed || busy) && styles.pressed]}
        >
          <Text style={[styles.cancelText, { color: colors.text }]}>取消</Text>
        </Pressable>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel="提交评价"
          accessibilityState={{ disabled: busy, busy }}
          disabled={busy}
          onPress={onSubmit}
          style={({ pressed }) => [styles.button, { backgroundColor: colors.accent }, (pressed || busy) && styles.pressed]}
        >
          {busy ? <ActivityIndicator color={colors.onAccent} size="small" /> : <Text style={[styles.submitText, { color: colors.onAccent }]}>提交</Text>}
        </Pressable>
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  content: { maxHeight: '88%', borderTopLeftRadius: 22, borderTopRightRadius: 22, paddingHorizontal: 16, paddingTop: 10 },
  expandedContent: { borderRadius: 24 },
  handle: { alignSelf: 'center', width: 38, height: 4, borderRadius: 2, marginBottom: 12 },
  title: { fontSize: 18, lineHeight: 25, fontWeight: '700' },
  logNotice: { fontSize: 13, lineHeight: 19, marginTop: 4, marginBottom: 12 },
  scroll: { flexGrow: 0, flexShrink: 1 },
  scrollContent: { paddingBottom: 8 },
  sectionTitle: { fontSize: 14, lineHeight: 20, fontWeight: '600', marginBottom: 8 },
  categories: { flexDirection: 'row', flexWrap: 'wrap', gap: 8, marginBottom: 16 },
  category: { minHeight: 36, borderWidth: 1, borderRadius: 10, paddingHorizontal: 11, alignItems: 'center', justifyContent: 'center' },
  categoryText: { fontSize: 13, lineHeight: 19 },
  note: { minHeight: 96, maxHeight: 150, borderWidth: 1, borderRadius: 12, paddingHorizontal: 11, paddingVertical: 9, fontSize: 14, lineHeight: 21 },
  footer: { flexDirection: 'row', gap: 10, paddingTop: 12 },
  button: { flex: 1, minHeight: 42, borderRadius: 12, alignItems: 'center', justifyContent: 'center' },
  cancel: { borderWidth: 1 },
  cancelText: { fontSize: 15, lineHeight: 21, fontWeight: '600' },
  submitText: { fontSize: 15, lineHeight: 21, fontWeight: '700' },
  pressed: { opacity: 0.5 },
});

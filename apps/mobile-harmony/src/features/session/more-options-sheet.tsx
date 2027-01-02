import { useEffect, useRef } from 'react';
import { ActivityIndicator, Modal, Pressable, ScrollView, StyleSheet, Text, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import { Typography } from '@/constants/theme';
import { useAppTheme } from '@/hooks/use-app-theme';
import type { AttachmentSource } from '@/lib/attachment-picker';
import { AgentPresetBadge } from '@shared/components/agent-preset-badge';
import type { AgentPresetState } from '@shared/hooks/use-agent-preset';
import { AttachmentPickerGrid } from '@shared/components/attachment-picker-grid';
import { modelLabel, sameModelSelection } from '@shared/lib/session-model';
import { useResponsiveLayout } from '@shared/hooks/use-responsive-layout';
import type { MobileSessionModelCatalog } from '@shared/types/mobile';

export function MoreOptionsSheet({
  visible,
  presetState,
  catalog,
  refreshing,
  attachmentSlots,
  onPickAttachments,
  onClose,
  onOpenModel,
  onOpenExpert,
  expertLabel,
  expertDisabled,
  expertDisabledReason,
  attachmentPurpose = 'current',
}: {
  visible: boolean;
  presetState?: AgentPresetState;
  catalog: MobileSessionModelCatalog | null;
  refreshing: boolean;
  /** Remaining attachment slots; zero disables the pickers. */
  attachmentSlots: number;
  onPickAttachments: (source: AttachmentSource) => void;
  onClose: () => void;
  onOpenModel?: () => void;
  onOpenExpert?: () => void;
  expertLabel?: string | null;
  expertDisabled?: boolean;
  expertDisabledReason?: string | null;
  attachmentPurpose?: 'current' | 'first';
}) {
  const theme = useAppTheme();
  const insets = useSafeAreaInsets();
  const layout = useResponsiveLayout();
  const sheetTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => () => {
    if (sheetTimer.current !== null) clearTimeout(sheetTimer.current);
  }, []);
  const diverged = catalog !== null && !sameModelSelection(catalog.effective, catalog.default);
  const pickersDisabled = attachmentSlots <= 0;
  return (
    <Modal visible={visible} transparent animationType="fade" onRequestClose={onClose}>
      <View style={[styles.overlay, layout.isExpanded && styles.expandedOverlay]}>
        <Pressable accessibilityLabel="关闭更多输入选项" style={styles.backdrop} onPress={onClose} />
        <View style={[styles.sheet, layout.isExpanded && { width: '100%', maxWidth: layout.sheetMaxWidth, borderRadius: 24 }, { backgroundColor: theme.surface, paddingBottom: layout.isExpanded ? 12 : Math.max(insets.bottom, 12) }]}>
          <View style={[styles.handle, { backgroundColor: theme.border }]} />
          <Text style={[styles.title, { color: theme.text }]}>更多输入选项</Text>
          <ScrollView keyboardShouldPersistTaps="handled" style={{ flexGrow: 0 }}>
            <AttachmentPickerGrid
              colors={theme}
              captionSize={Typography.caption}
              disabled={pickersDisabled}
              onPick={onPickAttachments}
            />
            <Text style={[styles.attachmentHint, { color: theme.textSecondary }]}>
              {pickersDisabled
                ? '已达单条消息附件上限，请先发送或移除部分附件。'
                : `附件随${attachmentPurpose === 'first' ? '首条' : '当前'}指令发送，先进入待发送区，可继续补充文字。还可添加 ${attachmentSlots} 个。`}
            </Text>
            {onOpenModel ? (
              <Pressable
                accessibilityRole="button"
                accessibilityLabel="选择会话模型"
                onPress={() => {
                  if (sheetTimer.current !== null) return;
                  onClose();
                  // RNOH must finish dismissing the current native Modal before presenting ModelSheet.
                  sheetTimer.current = setTimeout(() => {
                    sheetTimer.current = null;
                    onOpenModel?.();
                  }, 250);
                }}
                style={({ pressed }) => [styles.modelAction, { backgroundColor: pressed ? theme.surfaceMuted : 'transparent' }]}
              >
                <View style={styles.actionCopy}>
                  <Text style={[styles.actionTitle, { color: theme.text }]}>选择模型</Text>
                  <View style={styles.currentRow}>
                    {diverged ? <View style={[styles.dot, { backgroundColor: theme.accent }]} /> : null}
                    <Text numberOfLines={1} style={[styles.currentModel, { color: theme.textSecondary }]}>
                      {catalog ? modelLabel(catalog, catalog.effective) : '查看当前会话与可用模型'}
                    </Text>
                  </View>
                </View>
                {refreshing ? <ActivityIndicator color={theme.accent} size="small" /> : <Text style={[styles.chevron, { color: theme.textSecondary }]}>›</Text>}
              </Pressable>
            ) : null}
            {onOpenExpert ? (
              <Pressable
                accessibilityRole="button"
                accessibilityLabel="选择专家"
                accessibilityState={{ disabled: expertDisabled === true }}
                disabled={expertDisabled === true}
                onPress={() => {
                  if (sheetTimer.current !== null) return;
                  onClose();
                  // RNOH must finish dismissing the current native Modal before presenting the expert sheet.
                  sheetTimer.current = setTimeout(() => {
                    sheetTimer.current = null;
                    onOpenExpert?.();
                  }, 250);
                }}
                style={({ pressed }) => [
                  styles.modelAction,
                  {
                    backgroundColor: pressed && expertDisabled !== true ? theme.surfaceMuted : 'transparent',
                    opacity: expertDisabled === true ? 0.45 : 1,
                  },
                ]}
              >
                <View style={styles.actionCopy}>
                  <Text style={[styles.actionTitle, { color: theme.text }]}>选择专家</Text>
                  <Text numberOfLines={1} style={[styles.currentModel, { color: theme.textSecondary }]}>
                    {expertDisabled === true
                      ? expertDisabledReason ?? (expertLabel ? `专家 · ${expertLabel}（当前不可更换）` : '当前不可选择专家')
                      : expertLabel ? `专家 · ${expertLabel}` : '为当前消息选择本机专家'}
                  </Text>
                </View>
                <Text style={[styles.chevron, { color: theme.textSecondary }]}>›</Text>
              </Pressable>
            ) : null}
            {presetState ? (
              <View style={styles.modelAction}>
                <Text style={[styles.actionTitle, { flex: 1, color: theme.text }]}>会话模式</Text>
                <AgentPresetBadge {...presetState} colors={theme} />
              </View>
            ) : null}
          </ScrollView>
        </View>
      </View>
    </Modal>
  );
}

const styles = StyleSheet.create({
  overlay: { flex: 1, justifyContent: 'flex-end', backgroundColor: 'rgba(0,0,0,0.42)' },
  expandedOverlay: { justifyContent: 'center', alignItems: 'center', padding: 32 },
  backdrop: { position: 'absolute', top: 0, right: 0, bottom: 0, left: 0 },
  sheet: { maxHeight: '90%', borderTopLeftRadius: 22, borderTopRightRadius: 22, paddingHorizontal: 16, paddingTop: 10 },
  handle: { alignSelf: 'center', width: 38, height: 4, borderRadius: 2, marginBottom: 14 },
  title: { fontSize: Typography.title, lineHeight: 24, fontWeight: '700', marginBottom: 10 },
  attachmentHint: { fontSize: Typography.caption, lineHeight: 18, paddingHorizontal: 2, paddingTop: 10, paddingBottom: 4 },
  modelAction: { minHeight: 62, borderRadius: 14, paddingHorizontal: 12, paddingVertical: 10, flexDirection: 'row', alignItems: 'center', gap: 12, marginTop: 6 },
  actionCopy: { flex: 1, gap: 4 },
  actionTitle: { fontSize: Typography.control, lineHeight: 21, fontWeight: '600' },
  currentRow: { flexDirection: 'row', alignItems: 'center', gap: 6 },
  currentModel: { flexShrink: 1, fontSize: Typography.secondary, lineHeight: 18 },
  dot: { width: 6, height: 6, borderRadius: 3 },
  chevron: { fontSize: 28, lineHeight: 30 },
});

import { Modal, Pressable, StyleSheet, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import { MessageFeedbackForm } from '@shared/components/message-feedback-form';
import type { MessageFeedbackDraft } from '@shared/lib/message-feedback';
import { useAppTheme } from '@/hooks/use-app-theme';
import { useResponsiveLayout } from '@shared/hooks/use-responsive-layout';

export function MessageFeedbackSheet({
  draft,
  busy,
  onChange,
  onCancel,
  onSubmit,
}: {
  draft: MessageFeedbackDraft | null;
  busy: boolean;
  onChange: (patch: Partial<Pick<MessageFeedbackDraft, 'category' | 'note'>>) => void;
  onCancel: () => void;
  onSubmit: () => void;
}) {
  const theme = useAppTheme();
  const insets = useSafeAreaInsets();
  const layout = useResponsiveLayout();
  const close = () => { if (!busy) onCancel(); };
  return (
    <Modal visible={draft !== null} transparent animationType="fade" onRequestClose={close}>
      <View style={[styles.overlay, layout.isExpanded && styles.expandedOverlay]}>
        <Pressable accessibilityRole="button" accessibilityLabel="关闭评价表单" accessibilityState={{ disabled: busy }} style={styles.backdrop} onPress={close} />
        {draft ? (
          <View style={layout.isExpanded && { width: '100%', maxWidth: layout.sheetMaxWidth }}>
            <MessageFeedbackForm
              draft={draft}
              busy={busy}
              colors={theme}
              bottomInset={layout.isExpanded ? 12 : insets.bottom}
              expanded={layout.isExpanded}
              onChange={onChange}
              onCancel={close}
              onSubmit={onSubmit}
            />
          </View>
        ) : null}
      </View>
    </Modal>
  );
}

const styles = StyleSheet.create({
  overlay: { flex: 1, justifyContent: 'flex-end', backgroundColor: 'rgba(0,0,0,0.42)' },
  expandedOverlay: { justifyContent: 'center', alignItems: 'center', padding: 32 },
  backdrop: { ...StyleSheet.absoluteFill },
});

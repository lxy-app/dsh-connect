import { Modal, Pressable, StyleSheet, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import { MessageFeedbackForm } from '@shared/components/message-feedback-form';
import type { MessageFeedbackDraft } from '@shared/lib/message-feedback';
import { useAppTheme } from '@/hooks/use-app-theme';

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
  const close = () => { if (!busy) onCancel(); };
  return (
    <Modal visible={draft !== null} transparent animationType="slide" onRequestClose={close}>
      <View style={styles.overlay}>
        <Pressable accessibilityRole="button" accessibilityLabel="关闭评价表单" accessibilityState={{ disabled: busy }} style={styles.backdrop} onPress={close} />
        {draft ? (
          <MessageFeedbackForm
            draft={draft}
            busy={busy}
            colors={theme}
            bottomInset={insets.bottom}
            onChange={onChange}
            onCancel={close}
            onSubmit={onSubmit}
          />
        ) : null}
      </View>
    </Modal>
  );
}

const styles = StyleSheet.create({
  overlay: { flex: 1, justifyContent: 'flex-end', backgroundColor: 'rgba(0,0,0,0.42)' },
  backdrop: { ...StyleSheet.absoluteFill },
});

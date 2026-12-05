import { useState, type ReactNode } from 'react';
import { Pressable, StyleSheet, Text, View } from 'react-native';

import { MESSAGE_BODY_PREVIEW_HEIGHT, messageBodyOverflows } from '../lib/message-body-collapse';

type Props = {
  children: ReactNode;
  afterBody?: ReactNode;
  streaming: boolean;
  textLength: number;
  colors: { accent: string; textSecondary: string };
};

/**
 * Clips the visible viewport without truncating or duplicating the rendered body.
 * The child keeps its natural height so visible Markdown links and images retain
 * their existing behavior while content outside the clipped bounds cannot be hit.
 */
export function CollapsibleMessageBody({ children, afterBody, streaming, textLength, colors }: Props) {
  const [expanded, setExpanded] = useState(false);
  const [contentHeight, setContentHeight] = useState(0);
  const collapsible = messageBodyOverflows(contentHeight, streaming);
  const collapsed = collapsible && !expanded;

  return (
    <>
      <View style={[styles.viewport, collapsed && styles.viewportCollapsed]}>
        <View
          onLayout={(event) => setContentHeight(event.nativeEvent.layout.height)}
          style={collapsed ? styles.contentCollapsed : undefined}
        >
          {children}
        </View>
      </View>
      {collapsed ? (
        <Text style={[styles.continuation, { color: colors.textSecondary }]}>
          … 后续内容已收起，展开继续阅读
        </Text>
      ) : null}
      {afterBody}
      {collapsible ? (
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={expanded ? '收起长消息' : '展开长消息'}
          accessibilityState={{ expanded }}
          onPress={() => setExpanded((current) => !current)}
          style={({ pressed }) => [styles.toggle, pressed && styles.pressed]}
        >
          <Text style={[styles.toggleText, { color: colors.accent }]}>
            {expanded ? '收起' : `展开全文（${textLength} 字）`}
          </Text>
        </Pressable>
      ) : null}
    </>
  );
}

const styles = StyleSheet.create({
  viewport: { alignSelf: 'stretch' },
  viewportCollapsed: { height: MESSAGE_BODY_PREVIEW_HEIGHT, overflow: 'hidden' },
  // Absolute positioning keeps Yoga from passing the viewport's height clamp
  // into the measured child, so a second onLayout cannot collapse the feedback loop.
  contentCollapsed: { position: 'absolute', left: 0, right: 0, top: 0 },
  continuation: { fontSize: 12, lineHeight: 18, paddingTop: 4 },
  toggle: { alignSelf: 'flex-start', justifyContent: 'center', minHeight: 28, paddingVertical: 4 },
  toggleText: { fontSize: 14, lineHeight: 20, fontWeight: '700' },
  pressed: { opacity: 0.6 },
});

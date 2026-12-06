import { useRef, useState } from 'react';
import { PanResponder, Pressable, StyleSheet, Text, View } from 'react-native';

import { workspaceReorderTargetIndex } from '../lib/workspace-order';

type SortableWorkspaceRowProps = {
  readonly name: string;
  readonly index: number;
  readonly count: number;
  readonly colors: {
    readonly surface: string;
    readonly surfaceMuted: string;
    readonly accent: string;
    readonly accentSoft: string;
    readonly text: string;
    readonly textSecondary: string;
    readonly border: string;
  };
  readonly onReorder: (targetIndex: number) => void;
};

const FALLBACK_ROW_HEIGHT = 52;

/** A handle-only vertical drag keeps ordinary scrolling and workspace taps separate. */
export function SortableWorkspaceRow({ name, index, count, colors, onReorder }: SortableWorkspaceRowProps) {
  const [dragging, setDragging] = useState(false);
  const [offsetY, setOffsetY] = useState(0);
  const [rowHeight, setRowHeight] = useState(FALLBACK_ROW_HEIGHT);
  const latest = useRef({ index, count, rowHeight, onReorder });
  latest.current = { index, count, rowHeight, onReorder };
  const panResponder = useRef(PanResponder.create({
    onMoveShouldSetPanResponder: (_event, gesture) => isVerticalDrag(gesture.dx, gesture.dy),
    onMoveShouldSetPanResponderCapture: (_event, gesture) => isVerticalDrag(gesture.dx, gesture.dy),
    onPanResponderGrant: () => {
      setDragging(true);
      setOffsetY(0);
    },
    onPanResponderMove: (_event, gesture) => setOffsetY(gesture.dy),
    onPanResponderTerminationRequest: () => false,
    onPanResponderRelease: (_event, gesture) => {
      const current = latest.current;
      const target = workspaceReorderTargetIndex(current.index, current.count, gesture.dy, current.rowHeight);
      setDragging(false);
      setOffsetY(0);
      current.onReorder(target);
    },
    onPanResponderTerminate: () => {
      setDragging(false);
      setOffsetY(0);
    },
    onShouldBlockNativeResponder: () => true,
  })).current;

  return (
    <View
      onLayout={(event) => setRowHeight(event.nativeEvent.layout.height || FALLBACK_ROW_HEIGHT)}
      style={[
        styles.row,
        {
          backgroundColor: dragging ? colors.accentSoft : colors.surfaceMuted,
          borderColor: dragging ? colors.accent : colors.border,
          zIndex: dragging ? 10 : 0,
          elevation: dragging ? 4 : 0,
          transform: [{ translateY: dragging ? offsetY : 0 }],
        },
      ]}
    >
      <Text numberOfLines={1} style={[styles.name, { color: colors.text }]}>{name}</Text>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={`上移 ${name}`}
        accessibilityState={{ disabled: index === 0 }}
        disabled={index === 0}
        onPress={() => onReorder(index - 1)}
        style={({ pressed }) => [styles.moveButton, pressed && styles.pressed, index === 0 && styles.disabled]}
      >
        <Text style={[styles.moveText, { color: colors.textSecondary }]}>↑</Text>
      </Pressable>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={`下移 ${name}`}
        accessibilityState={{ disabled: index === count - 1 }}
        disabled={index === count - 1}
        onPress={() => onReorder(index + 1)}
        style={({ pressed }) => [styles.moveButton, pressed && styles.pressed, index === count - 1 && styles.disabled]}
      >
        <Text style={[styles.moveText, { color: colors.textSecondary }]}>↓</Text>
      </Pressable>
      <View
        {...panResponder.panHandlers}
        accessible
        accessibilityLabel={`拖动 ${name} 调整顺序`}
        accessibilityHint="上下拖动专用手柄调整位置，也可使用上移和下移按钮"
        style={[styles.dragHandle, { backgroundColor: colors.surface }]}
      >
        <Text style={[styles.handleText, { color: dragging ? colors.accent : colors.textSecondary }]}>☰</Text>
      </View>
    </View>
  );
}

function isVerticalDrag(dx: number, dy: number): boolean {
  return Math.abs(dy) >= 4 && Math.abs(dy) > Math.abs(dx);
}

const styles = StyleSheet.create({
  row: {
    minHeight: FALLBACK_ROW_HEIGHT,
    marginBottom: 5,
    borderWidth: StyleSheet.hairlineWidth,
    borderRadius: 10,
    paddingLeft: 11,
    paddingRight: 3,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 2,
  },
  name: {
    flex: 1,
    minWidth: 0,
    fontSize: 14,
    lineHeight: 20,
    fontWeight: '600',
  },
  moveButton: {
    width: 44,
    height: 44,
    alignItems: 'center',
    justifyContent: 'center',
    borderRadius: 8,
  },
  moveText: {
    fontSize: 19,
    lineHeight: 24,
    fontWeight: '600',
  },
  dragHandle: {
    width: 36,
    height: 44,
    alignItems: 'center',
    justifyContent: 'center',
    borderRadius: 8,
  },
  handleText: {
    fontSize: 19,
    lineHeight: 24,
  },
  pressed: {
    opacity: 0.55,
  },
  disabled: {
    opacity: 0.25,
  },
});

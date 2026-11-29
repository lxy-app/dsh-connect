import { useState } from 'react';
import { Pressable, ScrollView, StyleSheet, Text, View } from 'react-native';

import type { QueueAction, QueueItem } from '../lib/session-queue';

type Props = {
  items: QueueItem[];
  height: number;
  colors: { surface: string; surfaceMuted: string; text: string; textSecondary: string; border: string };
  busy: { id: string; action: QueueAction } | null;
  stale: boolean;
  running: boolean;
  onAction: (id: string, action: QueueAction) => void;
  onHeightChange?: (height: number) => void;
};

export function SessionQueueOverlay(props: Props) {
  const { items, colors, height } = props;
  const [selectedId, setSelectedId] = useState('');
  const [listOpen, setListOpen] = useState(false);
  const item = items.find((entry) => entry.id === selectedId) ?? items[0];
  if (!item || !height) return null;
  const showList = listOpen && items.length > 1;
  return (
    <View
      onLayout={(event) => props.onHeightChange?.(event.nativeEvent.layout.height)}
      style={[styles.card, { backgroundColor: colors.surface, borderColor: colors.border, maxHeight: Math.min(height, Math.max(112, height / 3)) }]}
    >
      <QueueEntry key={item.id} {...props} item={item} showList={showList}
        onToggleList={() => setListOpen(!showList)}
        onSelect={(id) => { setSelectedId(id); setListOpen(false); }} />
    </View>
  );
}

function QueueEntry({ item, items, colors, busy, running, stale, onAction, showList, onToggleList, onSelect }: Props & {
  item: QueueItem; showList: boolean; onToggleList: () => void; onSelect: (id: string) => void;
}) {
  const [expanded, setExpanded] = useState(false);
  const [previewHeight, setPreviewHeight] = useState(0);
  const [measuredHeight, setMeasuredHeight] = useState(0);
  const long = previewHeight > 0 && measuredHeight > previewHeight + 1;
  const controls = (
    <View style={styles.actions}>
      <Pressable accessibilityRole="button" accessibilityLabel="删除这条排队消息" disabled={!!busy || stale}
        onPress={() => onAction(item.id, 'remove')} style={({ pressed }) => [styles.delete, (pressed || !!busy || stale) && styles.dim]}>
        <View accessible={false} style={styles.bin}>
          <View style={[styles.handle, { backgroundColor: colors.textSecondary }]} />
          <View style={[styles.lid, { backgroundColor: colors.textSecondary }]} />
          <View style={[styles.can, { borderColor: colors.textSecondary }]} />
        </View>
      </Pressable>
      <Pressable accessibilityRole="button" accessibilityLabel="将这条消息插入当前轮" disabled={!running || !!busy || stale}
        onPress={() => onAction(item.id, 'steer')} style={({ pressed }) => [styles.target, (!running || !!busy || pressed || stale) && styles.dim]}>
        <Text style={[styles.pill, { color: colors.text, backgroundColor: colors.surfaceMuted }]}>
          {busy?.id === item.id && busy.action === 'steer' ? '插话中…' : '↑ 插话'}
        </Text>
      </Pressable>
    </View>
  );
  return (
    <>
      <View style={styles.header}>
        <Pressable accessibilityRole={items.length > 1 ? 'button' : undefined} disabled={items.length < 2} onPress={onToggleList}
          accessibilityLabel={`排队中，共 ${items.length} 条`} hitSlop={5} style={styles.queueLabel}>
          <View accessible={false} style={styles.layers}>
            <View style={[styles.layerBottom, { borderColor: colors.textSecondary }]} />
            <View style={[styles.layerTop, { borderColor: colors.textSecondary, backgroundColor: colors.surface }]} />
          </View>
          <Text style={[styles.caption, { color: colors.textSecondary }]}>
            {stale ? '等待同步' : '排队中'} · {items.length} 条{items.length > 1 ? (showList ? '  ▴' : '  ▾') : ''}
          </Text>
        </Pressable>
        {!showList && (expanded || long) && (
          <Pressable accessibilityRole="button" hitSlop={6} accessibilityState={{ expanded }}
            onPress={() => setExpanded(!expanded)}><Text style={[styles.caption, { color: colors.textSecondary }]}>
              {expanded ? '收起 ⌃' : '展开 ⌄'}
            </Text></Pressable>
        )}
      </View>
      {showList ? (
        <ScrollView keyboardShouldPersistTaps="always" style={styles.scroller}>
          {items.map((entry, index) => (
            <Pressable key={entry.id} accessibilityRole="button" onPress={() => onSelect(entry.id)} style={styles.choice}>
              <Text numberOfLines={2} style={[styles.body, { color: colors.text }]}>{index + 1}. {entry.text}</Text>
            </Pressable>
          ))}
        </ScrollView>
      ) : expanded ? (
        <>
          <ScrollView keyboardShouldPersistTaps="always" style={styles.scroller}>
            <Text selectable style={[styles.body, { color: colors.text }]}>{item.text}</Text>
          </ScrollView>
          {controls}
        </>
      ) : (
        <View style={styles.row}>
          <View style={styles.preview}>
            <Text accessible={false} accessibilityElementsHidden importantForAccessibility="no-hide-descendants" numberOfLines={3}
              onLayout={(event) => setMeasuredHeight(event.nativeEvent.layout.height)}
              style={[styles.body, styles.measure]}>{item.text}</Text>
            <Text numberOfLines={2} onLayout={(event) => setPreviewHeight(event.nativeEvent.layout.height)} ellipsizeMode="tail" style={[styles.body, { color: colors.text }]}>{item.text}</Text>
          </View>
          {controls}
        </View>
      )}
    </>
  );
}

const styles = StyleSheet.create({
  card: { position: 'absolute', bottom: 0, left: 12, right: 12, zIndex: 2, borderRadius: 16, borderWidth: StyleSheet.hairlineWidth,
    paddingHorizontal: 12, paddingVertical: 6, overflow: 'hidden' },
  header: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', minHeight: 24 },
  queueLabel: { flexDirection: 'row', alignItems: 'center', gap: 7 },
  layers: { width: 14, height: 15, alignItems: 'center' },
  layerTop: { position: 'absolute', top: 2, width: 9, height: 9, borderWidth: 1.3, borderRadius: 2, transform: [{ rotate: '45deg' }] },
  layerBottom: { position: 'absolute', top: 4, width: 9, height: 9, borderRightWidth: 1.3, borderBottomWidth: 1.3, transform: [{ rotate: '45deg' }] },
  caption: { fontSize: 12, fontWeight: '500' },
  row: { flexDirection: 'row', alignItems: 'center', gap: 6 },
  preview: { flex: 1, minWidth: 0 },
  measure: { position: 'absolute', left: 0, right: 0, top: 0, opacity: 0 },
  body: { fontSize: 15, lineHeight: 21 },
  scroller: { flexGrow: 0, flexShrink: 1, minHeight: 0 },
  actions: { flexDirection: 'row', alignItems: 'center', alignSelf: 'flex-end', gap: 3 },
  target: { minHeight: 44, justifyContent: 'center' },
  pill: { borderRadius: 16, overflow: 'hidden', fontSize: 14, fontWeight: '600', paddingHorizontal: 13, paddingVertical: 5 },
  delete: { height: 44, width: 44, alignItems: 'center', justifyContent: 'center' },
  bin: { width: 18, height: 19, alignItems: 'center' },
  handle: { width: 7, height: 2, borderTopLeftRadius: 2, borderTopRightRadius: 2 },
  lid: { width: 17, height: 2, borderRadius: 1 },
  can: { width: 13, height: 13, borderWidth: 1.6, borderBottomLeftRadius: 3, borderBottomRightRadius: 3 },
  choice: { minHeight: 44, justifyContent: 'center' },
  dim: { opacity: 0.5 },
});

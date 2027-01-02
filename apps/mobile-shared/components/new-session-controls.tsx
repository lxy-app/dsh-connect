import { useState, type ReactNode } from 'react';
import { ActivityIndicator, Keyboard, Modal, Pressable, ScrollView, StyleSheet, Text, View } from 'react-native';

import { useWorkspaceOrder } from '../hooks/use-workspace-order';
import { orderWorkspaces } from '../lib/workspace-order';
import type { MobileAgentPreset, MobileDesktopAccess } from '../types/mobile';
import { AgentPresetPicker } from './agent-preset-picker';
import { DeviceMenuChevron, SessionMenuButton, WorkspaceDisclosureChevron } from './session-header';

type Colors = {
  surface: string; border: string; accent: string; accentSoft: string; onAccent: string;
  text: string; textSecondary: string; success: string; statusNeutral: string;
};

type SheetProps = {
  colors: Colors;
  bottomInset: number;
  maxWidth?: number;
};

function ChoiceSheet({ colors, bottomInset, maxWidth, title, children, onClose }: SheetProps & {
  title: string; children: ReactNode; onClose: () => void;
}) {
  return (
    <Modal visible transparent animationType="fade" onRequestClose={onClose}>
      <View style={[styles.overlay, maxWidth ? styles.centered : null]}>
        <Pressable accessibilityLabel="关闭选择面板" style={StyleSheet.absoluteFill} onPress={onClose} />
        <View style={[styles.sheet, { backgroundColor: colors.surface, paddingBottom: Math.max(bottomInset, 16) },
          maxWidth ? { maxWidth, borderRadius: 22 } : null]}>
          <View style={styles.sheetHeading}>
            <Text style={[styles.heading, { color: colors.text }]}>{title}</Text>
            <Pressable accessibilityRole="button" onPress={onClose} hitSlop={10}>
              <Text style={{ color: colors.accent }}>完成</Text>
            </Pressable>
          </View>
          <ScrollView keyboardShouldPersistTaps="handled" style={styles.choices}>{children}</ScrollView>
        </View>
      </View>
    </Modal>
  );
}

export function NewSessionHeader({ value, disabled, onChange, onOpenDrawer, ...sheet }: SheetProps & {
  value?: MobileAgentPreset;
  disabled: boolean;
  onChange: (value: MobileAgentPreset | undefined) => void;
  onOpenDrawer?: () => void;
}) {
  const { colors } = sheet;
  const [open, setOpen] = useState(false);
  const label = value === 'ptc' ? '智能体模式' : value === 'standard' ? '传统模式' : '跟随桌面默认';
  return (
    <View style={[styles.header, { borderBottomColor: colors.border }]}>
      {onOpenDrawer && <SessionMenuButton onPress={onOpenDrawer} surface={colors.surface} color={colors.text} />}
      <Pressable accessibilityRole="button" accessibilityLabel={`新会话，选择会话模式，${label}`}
        disabled={disabled} onPress={() => { Keyboard.dismiss(); setOpen(true); }} style={styles.headingButton}>
        <Text style={[styles.heading, { color: colors.text }]}>新会话</Text>
        <View style={styles.inline}>
          <Text style={[styles.secondary, { color: colors.textSecondary }]}>{label}</Text>
          <DeviceMenuChevron expanded={open} color={colors.textSecondary} />
        </View>
      </Pressable>
      {open && <ChoiceSheet {...sheet} title="会话模式" onClose={() => setOpen(false)}>
        <AgentPresetPicker colors={colors} value={value} disabled={disabled} onChange={(next) => {
          onChange(next);
          setOpen(false);
        }} />
      </ChoiceSheet>}
    </View>
  );
}

export function NewSessionIntro({ colors, onContinue, icon }: {
  colors: Colors; onContinue?: () => void; icon: ReactNode;
}) {
  return (
    <View style={styles.intro}>
      <View style={[styles.terminal, { backgroundColor: colors.accentSoft }]} accessible={false}>
        <View style={[styles.angle, { borderColor: colors.accent }]} />
        <View style={[styles.cursor, { backgroundColor: colors.accent }]} />
      </View>
      <Text style={[styles.title, { color: colors.text }]}>想让 DSH 做什么？</Text>
      <Text style={[styles.subtitle, { color: colors.textSecondary }]}>输入第一条消息，开始新会话</Text>
      {onContinue && <Pressable accessibilityRole="button" onPress={onContinue} style={styles.resume}>
        {icon}
        <Text style={[styles.subtitle, { color: colors.textSecondary }]}>继续已有会话</Text>
        <WorkspaceDisclosureChevron expanded={false} color={colors.textSecondary} />
      </Pressable>}
    </View>
  );
}

type Targets = {
  desktop?: MobileDesktopAccess;
  workspace?: { id: string; name: string };
  disabled: boolean;
  onSelect: (deviceId: string, workspaceId: string) => void;
};

function WorkspaceGroup({ item, colors, desktop, workspace, disabled, onSelect }: Targets & {
  item: MobileDesktopAccess; colors: Colors;
}) {
  const { order } = useWorkspaceOrder(item.deviceId);
  const workspaces = orderWorkspaces(item.grant?.workspaces ?? [], order);
  return (
    <View style={styles.group}>
      <Text style={[styles.device, { color: colors.textSecondary }]}>{item.deviceName} · {item.online ? '在线' : '离线'}</Text>
      {workspaces.map((space) => {
        if (!space.scopes?.includes('read') || !space.scopes.includes('prompt')) return null;
        const selected = desktop?.deviceId === item.deviceId && workspace?.id === space.id;
        return (
          <Pressable key={space.id} accessibilityRole="radio" accessibilityState={{ selected, disabled }}
            disabled={disabled} onPress={() => onSelect(item.deviceId, space.id)}
            style={[styles.choice, selected && { backgroundColor: colors.accentSoft }]}>
            <Text style={[styles.name, { color: colors.text }]}>{space.name}</Text>
            {selected ? <Text style={{ color: colors.accent }}>✓</Text> : null}
          </Pressable>
        );
      })}
    </View>
  );
}

export function NewSessionTarget({ desktops, desktop, workspace, disabled, icon, onSelect, ...sheet }: Targets & SheetProps & {
  desktops: MobileDesktopAccess[]; icon: ReactNode;
}) {
  const { colors } = sheet;
  const [open, setOpen] = useState(false);
  return (
    <>
      <Pressable accessibilityRole="button" disabled={disabled}
        accessibilityLabel={`选择工作区，${workspace?.name ?? '未选择'}，${desktop?.deviceName ?? '未选择设备'}，${desktop?.online ? '在线' : '离线'}`}
        style={[styles.target, { backgroundColor: colors.surface }]} onPress={() => { Keyboard.dismiss(); setOpen(true); }}>
        {icon}
        <View style={styles.targetCopy}>
          <Text style={[styles.space, { color: colors.text }]} numberOfLines={1}>{workspace?.name ?? '请选择工作区'}</Text>
          <View style={styles.inline}>
            {desktop && <View style={[styles.dot, { backgroundColor: desktop.online ? colors.success : colors.statusNeutral }]} />}
            <Text style={[styles.secondary, { color: colors.textSecondary }]} numberOfLines={1} ellipsizeMode="middle">
              {desktop?.deviceName ?? '选择桌面设备'}
            </Text>
          </View>
        </View>
        <DeviceMenuChevron expanded={open} color={colors.text} />
      </Pressable>
      {open && <ChoiceSheet {...sheet} title="选择桌面和工作区" onClose={() => setOpen(false)}>
        {desktops.map((item) => (
          <WorkspaceGroup key={item.deviceId} item={item} colors={colors} disabled={disabled}
            desktop={desktop} workspace={workspace} onSelect={(device, space) => {
              onSelect(device, space);
              setOpen(false);
            }} />
        ))}
      </ChoiceSheet>}
    </>
  );
}

export function FirstPromptButton({ colors, busy, disabled, retry, onPress }: {
  colors: Colors; busy: boolean; disabled: boolean; retry: boolean; onPress: () => void;
}) {
  return (
    <Pressable accessibilityRole="button" accessibilityLabel={retry ? '重试创建并发送' : '创建会话并发送首条指令'}
      accessibilityState={{ busy, disabled }} disabled={disabled} onPress={onPress}
      style={({ pressed }) => [styles.send, { backgroundColor: colors.accent, opacity: disabled || pressed ? 0.45 : 1 }]}>
      {busy ? <ActivityIndicator size="small" color={colors.onAccent} /> : (
        <Text style={[styles.arrow, { color: colors.onAccent }]}>{retry ? '↻' : '↑'}</Text>
      )}
    </Pressable>
  );
}

const styles = StyleSheet.create({
  header: { flexDirection: 'row', alignItems: 'center', gap: 10, paddingHorizontal: 14, paddingVertical: 8, borderBottomWidth: StyleSheet.hairlineWidth },
  headingButton: { minHeight: 44, justifyContent: 'center', gap: 2 },
  heading: { fontSize: 16, lineHeight: 22, fontWeight: '600' },
  inline: { flexDirection: 'row', alignItems: 'center', gap: 6 },
  secondary: { flexShrink: 1, fontSize: 12, lineHeight: 18 },
  intro: { flexGrow: 1, alignItems: 'center', justifyContent: 'center', paddingVertical: 28, gap: 10 },
  terminal: { width: 58, height: 58, borderRadius: 19, justifyContent: 'center', alignItems: 'center', marginBottom: 6 },
  angle: { width: 15, height: 15, borderTopWidth: 2.5, borderRightWidth: 2.5, transform: [{ translateX: -8 }, { rotate: '45deg' }] },
  cursor: { position: 'absolute', right: 16, bottom: 19, height: 2.5, width: 10, borderRadius: 2 },
  title: { fontSize: 23, lineHeight: 33, fontWeight: '600' },
  subtitle: { fontSize: 14, lineHeight: 21 },
  resume: { flexDirection: 'row', alignItems: 'center', minHeight: 44, gap: 8, marginTop: 7 },
  target: { minHeight: 58, paddingHorizontal: 14, paddingVertical: 8, marginBottom: 9, flexDirection: 'row', alignItems: 'center', gap: 12, borderRadius: 14 },
  targetCopy: { flex: 1, minWidth: 0, gap: 1 },
  space: { fontSize: 15, lineHeight: 21, fontWeight: '500' },
  dot: { width: 6, height: 6, borderRadius: 3 },
  overlay: { flex: 1, justifyContent: 'flex-end', backgroundColor: 'rgba(0,0,0,0.42)' },
  centered: { justifyContent: 'center', alignItems: 'center' },
  sheet: { maxHeight: '85%', width: '100%', paddingHorizontal: 16, borderTopLeftRadius: 22, borderTopRightRadius: 22 },
  sheetHeading: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', paddingVertical: 16 },
  choices: { flexGrow: 0 },
  group: { marginBottom: 14 },
  device: { fontSize: 13, lineHeight: 19, marginVertical: 6 },
  choice: { minHeight: 46, borderRadius: 12, flexDirection: 'row', alignItems: 'center', paddingHorizontal: 12 },
  name: { fontSize: 15, lineHeight: 21, flex: 1 },
  send: { width: 38, height: 38, alignItems: 'center', justifyContent: 'center', borderRadius: 19 },
  arrow: { fontSize: 24, lineHeight: 28, fontWeight: '600' },
});

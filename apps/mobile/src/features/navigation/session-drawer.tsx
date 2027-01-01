import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ActivityIndicator,
  Animated,
  Modal,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  View,
} from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import { DevicePickerSheet } from '@shared/components/device-picker-sheet';
import { DesktopIndicator, DeviceMenuChevron, WorkspaceDisclosureChevron } from '@shared/components/session-header';
import { SortableWorkspaceRow } from '@shared/components/sortable-workspace-row';
import { ChatIcon } from '@/components/chat-icon';
import { Typography } from '@/constants/theme';
import { useAppTheme } from '@/hooks/use-app-theme';
import { describeMobileApiError, getMobileAccessOverview, getMobileSessions } from '@/lib/mobile-api';
import { mobileCache } from '@/lib/mobile-cache';
import {
  applySessionListResult,
  groupCachedSessionsByDevice,
  hasReadWorkspace,
  resolveSessionDrawerSelection,
  sessionsForWorkspace,
  type SessionDrawerDeviceData,
} from '@/lib/session-drawer-model';
import { formatRelative } from '@shared/lib/format';
import { mobileAccountScope } from '@shared/lib/mobile-cache';
import { moveWorkspaceId, orderWorkspaces } from '@shared/lib/workspace-order';
import { useWorkspaceOrder } from '@shared/hooks/use-workspace-order';
import { useMobileSession } from '@/providers/mobile-session-provider';
import type { MobileDesktopAccess, MobileSession } from '@shared/types/mobile';

export function SessionDrawer({
  visible,
  currentSessionId,
  currentDeviceId,
  currentWorkspaceId,
  onClose,
  onCreateSession,
  onOpenSession,
}: {
  visible: boolean;
  currentSessionId?: string;
  currentDeviceId: string;
  currentWorkspaceId: string;
  onClose: () => void;
  onCreateSession: (deviceId: string, workspaceId: string) => void;
  onOpenSession: (session: MobileSession) => void;
}) {
  const theme = useAppTheme();
  const insets = useSafeAreaInsets();
  const { authorized, session, cacheGeneration } = useMobileSession();
  const cacheScope = session ? mobileAccountScope(session) : null;
  const [desktops, setDesktops] = useState<MobileDesktopAccess[] | null>(null);
  const [deviceData, setDeviceData] = useState<Record<string, SessionDrawerDeviceData | undefined>>({});
  const [deviceId, setDeviceId] = useState(currentDeviceId);
  const [workspaceId, setWorkspaceId] = useState(currentWorkspaceId);
  const [expandedWorkspace, setExpandedWorkspace] = useState(currentWorkspaceId);
  const [sessionLimit, setSessionLimit] = useState(5);
  const [deviceMenu, setDeviceMenu] = useState(false);
  const [sortingDeviceId, setSortingDeviceId] = useState<string | null>(null);
  const [overviewLoading, setOverviewLoading] = useState(false);
  const [overviewError, setOverviewError] = useState<string | null>(null);
  const [slide] = useState(() => new Animated.Value(0));
  const activeRef = useRef(true);
  const accountRevisionRef = useRef(0);
  const overviewGenerationRef = useRef(0);
  const sessionGenerationsRef = useRef(new Map<string, number>());
  const overviewInFlightRef = useRef<Promise<string> | null>(null);
  const sessionInFlightRef = useRef(new Map<string, Promise<void>>());
  const freshOverviewRef = useRef(false);
  const freshSessionDevicesRef = useRef(new Set<string>());
  const desktopsRef = useRef<MobileDesktopAccess[] | null>(null);
  const selectionRef = useRef({ deviceId, workspaceId });

  const applySelection = useCallback((available: readonly MobileDesktopAccess[]) => {
    const next = resolveSessionDrawerSelection(available, selectionRef.current, {
      deviceId: currentDeviceId,
      workspaceId: currentWorkspaceId,
    });
    const previous = selectionRef.current;
    selectionRef.current = next;
    if (next.deviceId !== previous.deviceId) setDeviceId(next.deviceId);
    if (next.workspaceId !== previous.workspaceId) {
      setWorkspaceId(next.workspaceId);
      setExpandedWorkspace(next.workspaceId);
      setSessionLimit(5);
    }
    return next;
  }, [currentDeviceId, currentWorkspaceId]);

  const patchDeviceData = useCallback((targetDeviceId: string, patch: Partial<SessionDrawerDeviceData>) => {
    setDeviceData((current) => ({
      ...current,
      [targetDeviceId]: {
        sessions: current[targetDeviceId]?.sessions,
        warnings: current[targetDeviceId]?.warnings ?? [],
        loading: current[targetDeviceId]?.loading ?? false,
        error: current[targetDeviceId]?.error ?? null,
        ...patch,
      },
    }));
  }, []);

  useEffect(() => {
    activeRef.current = true;
    return () => {
      activeRef.current = false;
      accountRevisionRef.current += 1;
      overviewGenerationRef.current += 1;
    };
  }, []);

  // Preload the complete home snapshot even while the modal is hidden. Network
  // responses publish per section, so a late cache read cannot overwrite fresher data.
  useEffect(() => {
    const revision = ++accountRevisionRef.current;
    overviewGenerationRef.current += 1;
    sessionGenerationsRef.current.clear();
    overviewInFlightRef.current = null;
    sessionInFlightRef.current.clear();
    freshOverviewRef.current = false;
    freshSessionDevicesRef.current.clear();
    let active = true;
    if (!cacheScope) return () => { active = false; };

    void mobileCache.readHome(cacheScope).then((cached) => {
      if (!active || accountRevisionRef.current !== revision || !cached) return;
      const available = cached.overview.desktops.filter((desktop) => desktop.grant?.status === 'active');
      if (!freshOverviewRef.current) {
        desktopsRef.current = available;
        setDesktops(available);
        applySelection(available);
      }
      const grouped = groupCachedSessionsByDevice(available, cached.sessions);
      setDeviceData((current) => {
        const next = { ...current };
        for (const [targetDeviceId, sessions] of Object.entries(grouped)) {
          if (freshSessionDevicesRef.current.has(targetDeviceId)) continue;
          next[targetDeviceId] = {
            sessions,
            warnings: current[targetDeviceId]?.warnings ?? [],
            loading: current[targetDeviceId]?.loading ?? false,
            error: current[targetDeviceId]?.error ?? null,
          };
        }
        return next;
      });
    }).catch(() => undefined);
    return () => { active = false; };
  }, [applySelection, cacheGeneration, cacheScope]);

  const refreshOverview = useCallback((): Promise<string> => {
    if (overviewInFlightRef.current) return overviewInFlightRef.current;
    const revision = accountRevisionRef.current;
    const generation = ++overviewGenerationRef.current;
    setOverviewLoading(true);
    setOverviewError(null);
    const request = (async (): Promise<string> => {
      try {
        const access = await authorized((server, token) => getMobileAccessOverview(server, token));
        if (!activeRef.current || accountRevisionRef.current !== revision || overviewGenerationRef.current !== generation) return '';
        freshOverviewRef.current = true;
        const available = access.desktops.filter((desktop) => desktop.grant?.status === 'active');
        desktopsRef.current = available;
        setDesktops(available);
        return applySelection(available).deviceId;
      } catch (cause) {
        if (activeRef.current && accountRevisionRef.current === revision && overviewGenerationRef.current === generation) {
          setOverviewError(describeMobileApiError(cause));
        }
        return selectionRef.current.deviceId;
      } finally {
        if (activeRef.current && accountRevisionRef.current === revision && overviewGenerationRef.current === generation) {
          setOverviewLoading(false);
        }
      }
    })().finally(() => {
      if (overviewInFlightRef.current === request) overviewInFlightRef.current = null;
    });
    overviewInFlightRef.current = request;
    return request;
  }, [applySelection, authorized]);

  const refreshSessions = useCallback((targetDeviceId: string): Promise<void> => {
    if (!targetDeviceId) return Promise.resolve();
    const targetDesktop = desktopsRef.current?.find((desktop) => desktop.deviceId === targetDeviceId);
    if (targetDesktop && !hasReadWorkspace(targetDesktop)) {
      sessionGenerationsRef.current.set(targetDeviceId, (sessionGenerationsRef.current.get(targetDeviceId) ?? 0) + 1);
      sessionInFlightRef.current.delete(targetDeviceId);
      freshSessionDevicesRef.current.add(targetDeviceId);
      patchDeviceData(targetDeviceId, { sessions: undefined, warnings: [], loading: false, error: null });
      return Promise.resolve();
    }
    const existing = sessionInFlightRef.current.get(targetDeviceId);
    if (existing) return existing;
    const revision = accountRevisionRef.current;
    const generation = (sessionGenerationsRef.current.get(targetDeviceId) ?? 0) + 1;
    sessionGenerationsRef.current.set(targetDeviceId, generation);
    patchDeviceData(targetDeviceId, { loading: true, error: null });
    const isCurrent = () => activeRef.current
      && accountRevisionRef.current === revision
      && sessionGenerationsRef.current.get(targetDeviceId) === generation;
    const request = (async () => {
      let applied = false;
      try {
        const list = await authorized((server, token) => getMobileSessions(server, token, { deviceId: targetDeviceId }));
        if (!isCurrent()) return;
        if (list.warnings.length === 0) freshSessionDevicesRef.current.add(targetDeviceId);
        setDeviceData((current) => ({
          ...current,
          [targetDeviceId]: applySessionListResult(current[targetDeviceId], list),
        }));
        applied = true;
      } catch (cause) {
        if (isCurrent()) patchDeviceData(targetDeviceId, { error: describeMobileApiError(cause) });
      } finally {
        if (!applied && isCurrent()) patchDeviceData(targetDeviceId, { loading: false });
      }
    })().finally(() => {
      if (sessionInFlightRef.current.get(targetDeviceId) === request) {
        sessionInFlightRef.current.delete(targetDeviceId);
      }
    });
    sessionInFlightRef.current.set(targetDeviceId, request);
    return request;
  }, [authorized, patchDeviceData]);

  const refreshAll = useCallback(async () => {
    // Resolve access first: the route device may have been revoked, and an
    // empty route may need the first authorized device. Never query the stale id.
    await refreshOverview();
    const selectedDeviceId = selectionRef.current.deviceId;
    if (selectedDeviceId) await refreshSessions(selectedDeviceId);
  }, [refreshOverview, refreshSessions]);
  const refreshAllRef = useRef(refreshAll);
  useEffect(() => {
    refreshAllRef.current = refreshAll;
  }, [refreshAll]);

  useEffect(() => {
    if (!visible) return;
    slide.setValue(0);
    Animated.timing(slide, { toValue: 1, duration: 180, useNativeDriver: true }).start();
  }, [slide, visible]);

  useEffect(() => {
    if (!visible) return;
    const timer = setTimeout(() => {
      void refreshAllRef.current();
    }, 0);
    return () => clearTimeout(timer);
  }, [currentDeviceId, visible]);

  const desktop = desktops?.find((item) => item.deviceId === deviceId);
  const authorizedWorkspaces = desktop?.grant?.workspaces ?? [];
  const sorting = desktop !== undefined && sortingDeviceId === desktop.deviceId && authorizedWorkspaces.length > 1;
  const { order: workspaceOrder, setOrder: setWorkspaceOrder } = useWorkspaceOrder(desktop?.deviceId);
  const workspaces = orderWorkspaces(authorizedWorkspaces, workspaceOrder);
  const reorderWorkspace = (workspaceIdToMove: string, targetIndex: number) => {
    setWorkspaceOrder(moveWorkspaceId(workspaces.map((item) => item.id), workspaceIdToMove, targetIndex));
  };
  const translateX = useMemo(() => slide.interpolate({ inputRange: [0, 1], outputRange: [-340, 0] }), [slide]);
  const selectedDeviceData = deviceData[deviceId];
  const deviceSessions = selectedDeviceData?.sessions;
  const workspaceSessions = useMemo(() => {
    if (!deviceSessions) return null;
    const grouped = new Map<string, MobileSession[]>();
    for (const session of deviceSessions) {
      const items = grouped.get(session.workspaceId) ?? [];
      items.push(session);
      grouped.set(session.workspaceId, items);
    }
    return grouped;
  }, [deviceSessions]);
  const loading = overviewLoading || selectedDeviceData?.loading === true;
  const error = overviewError ?? selectedDeviceData?.error ?? null;
  const warnings = selectedDeviceData?.warnings ?? [];
  const canCreateInWorkspace = (id: string) => {
    const workspace = desktop?.grant?.workspaces.find((item) => item.id === id);
    return Boolean(
      desktop?.online
      && workspace?.scopes?.includes('read')
      && workspace.scopes.includes('prompt'),
    );
  };
  const selectedCanCreate = canCreateInWorkspace(workspaceId);
  const createInWorkspace = (id: string) => {
    if (!desktop || !canCreateInWorkspace(id)) return;
    onCreateSession(desktop.deviceId, id);
  };

  const selectDevice = (next: MobileDesktopAccess) => {
    setDeviceMenu(false);
    if (next.deviceId === desktop?.deviceId) return;
    const firstWorkspace = next.grant?.workspaces[0]?.id ?? '';
    selectionRef.current = { deviceId: next.deviceId, workspaceId: firstWorkspace };
    setDeviceId(next.deviceId);
    setWorkspaceId(firstWorkspace);
    setExpandedWorkspace(firstWorkspace);
    setSessionLimit(5);
    void refreshSessions(next.deviceId);
  };
  const closePicker = () => setDeviceMenu(false);
  const picker = deviceMenu && (
    <DevicePickerSheet
      devices={desktops ?? []}
      selectedId={desktop?.deviceId}
      loading={loading}
      error={error}
      colors={theme}
      desktopIcon={<ChatIcon name="desktop" size={24} color={theme.text} />}
      bottomInset={insets.bottom}
      onSelect={selectDevice}
      onClose={closePicker}
    />
  );

  return (
    <Modal visible={visible} transparent animationType="fade" onRequestClose={deviceMenu ? closePicker : onClose}>
      <View style={styles.layer}>
        <Pressable accessible={!deviceMenu} accessibilityLabel="关闭会话侧边栏" onPress={onClose} style={[styles.backdrop, { backgroundColor: '#00000066' }]} />
        <Animated.View
          accessibilityElementsHidden={deviceMenu}
          importantForAccessibility={deviceMenu ? 'no-hide-descendants' : 'auto'}
          style={[
            styles.drawer,
            {
              backgroundColor: theme.surface,
              borderColor: theme.border,
              paddingTop: insets.top,
              paddingBottom: insets.bottom,
              transform: [{ translateX }],
            },
          ]}
        >
          <View style={styles.deviceWrap}>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={desktop ? `切换桌面设备，${desktop.deviceName}，${desktop.online ? '在线' : '离线'}` : '选择桌面设备'}
              accessibilityState={{ expanded: deviceMenu }}
              onPress={() => setDeviceMenu(true)}
              style={({ pressed }) => [styles.deviceButton, pressed && styles.pressed]}
            >
              <DesktopIndicator Icon={ChatIcon} size={28} color={theme.text} online={desktop?.online}
                colors={theme} background={theme.surface} />
              <View style={styles.deviceText}>
                <Text numberOfLines={1} style={[styles.deviceName, { color: theme.text }]}>{desktop?.deviceName ?? '选择桌面'}</Text>
                <Text style={[styles.deviceMeta, { color: theme.textSecondary }]}>{desktop ? (desktop.online ? '在线 · Connector 已连接' : '离线 · 可查看历史会话') : '请选择桌面设备'}</Text>
              </View>
              <DeviceMenuChevron expanded={deviceMenu} color={theme.text} />
            </Pressable>
          </View>

          <View style={styles.drawerActions}>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="新建会话"
              accessibilityState={{ disabled: !selectedCanCreate }}
              disabled={!selectedCanCreate}
              onPress={() => createInWorkspace(workspaceId)}
              style={({ pressed }) => [
                styles.newButton,
                { borderColor: selectedCanCreate ? theme.accent : theme.border, backgroundColor: selectedCanCreate ? theme.accent : theme.surfaceMuted },
                pressed && styles.pressed,
              ]}
            >
              <Text style={[styles.newIcon, { color: selectedCanCreate ? theme.onAccent : theme.textSecondary }]}>＋</Text>
              <Text style={[styles.newText, { color: selectedCanCreate ? theme.onAccent : theme.textSecondary }]}>新建会话</Text>
              <Text numberOfLines={1} style={[styles.newWorkspace, { color: selectedCanCreate ? theme.onAccent : theme.textSecondary }]}>· {workspaces.find((item) => item.id === workspaceId)?.name ?? ''}</Text>
            </Pressable>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="同步会话"
              disabled={loading}
              onPress={() => void refreshAll()}
              style={[styles.syncButton, { borderColor: theme.border, backgroundColor: theme.surface }]}
            >
              {loading ? <ActivityIndicator color={theme.accent} size="small" /> : <Text style={[styles.syncIcon, { color: theme.accent }]}>↻</Text>}
            </Pressable>
          </View>

          {error ? <Pressable onPress={() => void refreshAll()} style={[styles.error, { backgroundColor: theme.warningSoft }]}><Text style={[styles.errorText, { color: theme.warning }]}>{error} · 点击重试</Text></Pressable> : null}
          {warnings.length > 0 ? (
            <View style={[styles.error, { backgroundColor: theme.warningSoft }]}>
              <Text style={[styles.errorText, { color: theme.warning }]}>
                部分会话暂不可用：{warnings.map((warning) => warning.code === 'device_offline' ? `${warning.deviceName}离线` : warning.message).join('；')}
              </Text>
            </View>
          ) : null}

          <ScrollView style={styles.scroll} contentContainerStyle={styles.scrollContent} showsVerticalScrollIndicator={false}>
            <View style={styles.sectionHead}>
              <Text style={[styles.sectionTitle, { color: theme.textSecondary }]}>工作区</Text>
              <Text style={[styles.sectionMeta, { color: theme.textSecondary }]}>{desktops === null ? '正在读取…' : sorting ? `${workspaces.length} 个 · 本机排序` : `${workspaces.length} 个 · 展开查看会话`}</Text>
              {workspaces.length > 1 ? (
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel={sorting ? '完成工作区排序' : '排序工作区'}
                  accessibilityState={{ expanded: sorting }}
                  onPress={() => setSortingDeviceId(sorting ? null : desktop?.deviceId ?? null)}
                  style={({ pressed }) => [styles.sortToggle, pressed && styles.pressed]}
                >
                  <Text style={[styles.sortToggleText, { color: theme.accent }]}>{sorting ? '完成' : '排序'}</Text>
                </Pressable>
              ) : null}
            </View>
            {sorting ? <Text style={[styles.sortHint, { color: theme.textSecondary }]}>拖动手柄或用 ↑ ↓ 调整；顺序仅保存在本机</Text> : null}
            {desktops === null ? (
              <Text style={[styles.empty, { color: theme.textSecondary }]}>{overviewError ? '设备与工作区尚未加载' : '正在读取设备与工作区…'}</Text>
            ) : desktops.length === 0 ? (
              <Text style={[styles.empty, { color: theme.textSecondary }]}>暂无已授权工作区</Text>
            ) : null}
            {workspaces.map((workspace, index) => {
              if (sorting) {
                return (
                  <SortableWorkspaceRow
                    key={workspace.id}
                    name={workspace.name}
                    index={index}
                    count={workspaces.length}
                    colors={theme}
                    onReorder={(targetIndex) => reorderWorkspace(workspace.id, targetIndex)}
                  />
                );
              }
              const items = sessionsForWorkspace(workspaceSessions, workspace);
              const open = expandedWorkspace === workspace.id;
              const canCreate = canCreateInWorkspace(workspace.id);
              const canRead = workspace.scopes?.includes('read') === true;
              const shown = open ? items.slice(0, sessionLimit) : [];
              const remaining = Math.max(0, items.length - shown.length);
              return (
                <View key={workspace.id} style={styles.workspaceGroup}>
                  <View style={styles.workspaceRow}>
                    <Pressable
                      accessibilityRole="button"
                      accessibilityState={{ expanded: open }}
                      onPress={() => {
                        selectionRef.current = { deviceId, workspaceId: workspace.id };
                        setWorkspaceId(workspace.id);
                        setExpandedWorkspace(open ? '' : workspace.id);
                        setSessionLimit(5);
                      }}
                      style={[styles.workspaceButton, workspace.id === workspaceId && { backgroundColor: theme.accentSoft }]}
                    >
                      <Text style={[styles.workspaceIcon, { color: workspace.id === workspaceId ? theme.accent : theme.textSecondary }]}>▱</Text>
                      <Text numberOfLines={1} style={[styles.workspaceName, { color: workspace.id === workspaceId ? theme.accent : theme.textSecondary }]}>{workspace.name}</Text>
                      <Text style={[styles.workspaceCount, { color: theme.textSecondary }]}>{!canRead ? '—' : deviceSessions === undefined ? (selectedDeviceData?.loading ? '…' : '—') : items.length}</Text>
                      <WorkspaceDisclosureChevron expanded={open} color={theme.textSecondary} />
                    </Pressable>
                    <Pressable
                      accessibilityRole="button"
                      accessibilityLabel={`在 ${workspace.name} 中新建会话`}
                      accessibilityState={{ disabled: !canCreate }}
                      disabled={!canCreate}
                      onPress={() => createInWorkspace(workspace.id)}
                      style={({ pressed }) => [styles.workspaceAdd, pressed && styles.pressed]}
                    >
                      <Text style={[styles.workspaceAddText, { color: canCreate ? theme.accent : theme.textSecondary }]}>＋</Text>
                    </Pressable>
                  </View>
                  {open ? (
                    <View style={styles.sessionGroup}>
                      {!canRead ? (
                        <Text style={[styles.empty, { color: theme.textSecondary }]}>没有会话查看权限</Text>
                      ) : deviceSessions === undefined ? (
                        <Text style={[styles.empty, { color: theme.textSecondary }]}>{selectedDeviceData?.loading ? '正在读取会话…' : warnings.length > 0 ? '会话暂不可用，请稍后重试' : selectedDeviceData?.error ? '会话加载失败，点击上方重试' : '会话尚未加载，点击同步重试'}</Text>
                      ) : items.length === 0 ? (
                        <Text style={[styles.empty, { color: theme.textSecondary }]}>{warnings.length > 0 ? '会话暂不可用，请稍后重试' : selectedDeviceData?.error ? '会话加载失败，点击上方重试' : '这个工作区还没有会话'}</Text>
                      ) : null}
                      {shown.map((session) => (
                        <Pressable
                          key={session.sessionId}
                          accessibilityRole="button"
                          onPress={() => onOpenSession(session)}
                          style={[styles.sessionButton, session.sessionId === currentSessionId && { backgroundColor: theme.accentSoft }]}
                        >
                          <View style={[styles.sessionDot, { backgroundColor: session.status === 'running' ? theme.accent : theme.success }]} />
                          <View style={styles.sessionText}>
                            <Text numberOfLines={1} style={[styles.sessionTitle, { color: theme.text }]}>{session.title}</Text>
                            <Text numberOfLines={1} style={[styles.sessionMeta, { color: theme.textSecondary }]}>{session.status === 'running' ? '运行中' : '空闲'} · {formatRelative(session.updatedAt)}</Text>
                          </View>
                          <Text style={[styles.chevron, { color: theme.textSecondary }]}>›</Text>
                        </Pressable>
                      ))}
                      {remaining > 0 ? (
                        <Pressable accessibilityRole="button" onPress={() => setSessionLimit(Number.MAX_SAFE_INTEGER)} style={styles.moreButton}>
                          <Text style={[styles.moreText, { color: theme.textSecondary }]}>查看更多（{remaining}）</Text>
                          <Text style={[styles.chevron, { color: theme.textSecondary }]}>›</Text>
                        </Pressable>
                      ) : items.length > 5 ? (
                        <Pressable accessibilityRole="button" onPress={() => setSessionLimit(5)} style={styles.moreButton}>
                          <Text style={[styles.moreText, { color: theme.textSecondary }]}>收起</Text>
                          <Text style={[styles.chevron, { color: theme.textSecondary }]}>⌃</Text>
                        </Pressable>
                      ) : null}
                    </View>
                  ) : null}
                </View>
              );
            })}
          </ScrollView>
          <View style={[styles.footer, { borderTopColor: theme.border }]}>
            <View style={[styles.smallDot, { backgroundColor: desktop?.online ? theme.success : theme.textSecondary }]} />
            <Text style={[styles.footerText, { color: theme.textSecondary }]}>{desktop ? (desktop.online ? '设备在线' : '设备离线') : desktops === null ? '正在读取设备状态' : '未选择设备'} · 每个工作区默认展示 5 条会话</Text>
          </View>
        </Animated.View>
        {picker}
      </View>
    </Modal>
  );
}

const styles = StyleSheet.create({
  layer: { flex: 1, flexDirection: 'row' },
  backdrop: { ...StyleSheet.absoluteFill },
  drawer: { width: '86%', maxWidth: 340, borderRightWidth: 1, shadowColor: '#000', shadowOpacity: 0.18, shadowRadius: 20, elevation: 12 },
  deviceWrap: { paddingHorizontal: 14, paddingTop: 15, paddingBottom: 9 },
  deviceButton: { minHeight: 44, flexDirection: 'row', alignItems: 'center', gap: 8, paddingHorizontal: 2 },
  deviceText: { flex: 1, minWidth: 0 },
  deviceName: { fontSize: Typography.control, lineHeight: 21, fontWeight: '700' },
  deviceMeta: { fontSize: Typography.caption, lineHeight: 18, marginTop: 3 },
  smallDot: { width: 7, height: 7, borderRadius: 4 },
  drawerActions: { marginHorizontal: 14, marginBottom: 9, flexDirection: 'row', alignItems: 'center', gap: 8 },
  newButton: { flex: 1, minWidth: 0, minHeight: 42, borderWidth: 1, borderRadius: 12, flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: 5, paddingHorizontal: 10 },
  newIcon: { fontSize: 16, lineHeight: 19 },
  newText: { fontSize: Typography.body, lineHeight: 20, fontWeight: '700' },
  newWorkspace: { flexShrink: 1, fontSize: Typography.caption, lineHeight: 18 },
  syncButton: { width: 42, height: 42, borderWidth: 1, borderRadius: 12, alignItems: 'center', justifyContent: 'center' },
  syncIcon: { fontSize: 19, lineHeight: 22 },
  error: { marginHorizontal: 14, marginBottom: 8, padding: 9, borderRadius: 9 },
  errorText: { fontSize: Typography.secondary, lineHeight: 20 },
  scroll: { flex: 1 },
  scrollContent: { paddingHorizontal: 10, paddingBottom: 14 },
  sectionHead: { flexDirection: 'row', alignItems: 'center', paddingHorizontal: 6, paddingTop: 12, paddingBottom: 7 },
  sectionTitle: { fontSize: Typography.secondary, lineHeight: 19, fontWeight: '600' },
  sectionMeta: { marginLeft: 'auto', fontSize: Typography.caption, lineHeight: 18 },
  sortToggle: { minWidth: 50, minHeight: 44, marginLeft: 8, paddingHorizontal: 7, alignItems: 'center', justifyContent: 'center', borderRadius: 8 },
  sortToggleText: { fontSize: Typography.secondary, lineHeight: 20, fontWeight: '700' },
  sortHint: { paddingHorizontal: 16, paddingBottom: 8, fontSize: Typography.caption, lineHeight: 18 },
  workspaceGroup: { marginBottom: 3 },
  workspaceRow: { flexDirection: 'row', alignItems: 'center' },
  workspaceButton: { flex: 1, minHeight: 39, flexDirection: 'row', alignItems: 'center', gap: 9, padding: 9, borderRadius: 10 },
  workspaceAdd: { width: 32, height: 36, marginRight: 3, alignItems: 'center', justifyContent: 'center', borderRadius: 9 },
  workspaceAddText: { fontSize: 17, lineHeight: 20 },
  workspaceIcon: { fontSize: 17 },
  workspaceName: { flex: 1, fontSize: Typography.body, lineHeight: 20 },
  workspaceCount: { fontSize: Typography.caption, lineHeight: 18 },
  chevron: { fontSize: 14, lineHeight: 17 },
  sessionGroup: { paddingLeft: 19, paddingVertical: 3 },
  sessionButton: { flexDirection: 'row', alignItems: 'center', gap: 8, paddingHorizontal: 9, paddingVertical: 9, borderRadius: 10 },
  sessionDot: { width: 6, height: 6, borderRadius: 3 },
  sessionText: { flex: 1, minWidth: 0 },
  sessionTitle: { fontSize: Typography.body, lineHeight: 20, fontWeight: '600' },
  sessionMeta: { fontSize: Typography.caption, lineHeight: 18, marginTop: 3 },
  moreButton: { marginLeft: 28, paddingHorizontal: 9, paddingVertical: 8, flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between' },
  moreText: { fontSize: Typography.secondary, lineHeight: 20 },
  empty: { padding: 16, fontSize: Typography.secondary, lineHeight: 20, textAlign: 'center' },
  footer: { borderTopWidth: StyleSheet.hairlineWidth, paddingHorizontal: 17, paddingVertical: 12, flexDirection: 'row', alignItems: 'center', gap: 6 },
  footerText: { flex: 1, fontSize: Typography.caption, lineHeight: 18 },
  pressed: { opacity: 0.65 },
});

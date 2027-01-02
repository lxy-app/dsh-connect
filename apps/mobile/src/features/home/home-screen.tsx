import { useFocusEffect, useLocalSearchParams, useRouter } from 'expo-router';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ActivityIndicator,
  Pressable,
  StyleSheet,
  Text,
  View,
} from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import { TabBar, type HomeTab } from '@/components/tab-bar';
import { Typography } from '@/constants/theme';
import { useAppTheme } from '@/hooks/use-app-theme';
import {
  describeMobileApiError,
  getMobileAccessOverview,
  getMobileOwnedDevices,
  getMobileSessions,
} from '@/lib/mobile-api';
import { InteractionsScreen } from '@/features/interactions/interactions-screen';
import { useInteractions } from '@/providers/interactions-provider';
import { mobileCache } from '@/lib/mobile-cache';
import { shouldPersistMobileHomeSnapshot } from '@/lib/mobile-home-cache-policy';
import { mobileAccountScope } from '@shared/lib/mobile-cache';
import { settleMobileOverviewAndSessions } from '@shared/lib/mobile-overview-and-sessions';
import { mergeMobileSessionPage, shouldAttemptInitialSessionRestore } from '@shared/lib/session-restore';
import { mergeMobileHomeDevices, resolveMobileNewSessionAction } from '@shared/lib/mobile-home';
import { useMobileSession } from '@/providers/mobile-session-provider';
import type {
  MobileAccessOverview,
  MobileOwnedDeviceList,
  MobileSession,
  MobileSessionList,
} from '@shared/types/mobile';

import { DevicesTab } from './devices-tab';
import { ProfileTab } from './profile-tab';
import { SessionsTab, type SessionStatusFilter, type WorkspaceFilter } from './sessions-tab';
import type { WorkspaceEntry } from './workspaces-tab';

const initialRestoreScopes = new Set<string>();

export function HomeScreen() {
  const theme = useAppTheme();
  const router = useRouter();
  const params = useLocalSearchParams<{ tab?: HomeTab }>();
  const insets = useSafeAreaInsets();
  const { session, authorized, disconnect, lastSession, rememberSession, cacheGeneration } = useMobileSession();
  const { pendingCount } = useInteractions();
  const openInteractions = () => router.push('/interactions');
  const requestedTab = params.tab === 'interactions' || params.tab === 'devices' || params.tab === 'profile' ? params.tab : 'sessions';
  const tab = requestedTab;
  const setTab = (next: HomeTab) => router.setParams({ tab: next });
  const [overview, setOverview] = useState<MobileAccessOverview | null>(null);
  const [ownedDevices, setOwnedDevices] = useState<MobileOwnedDeviceList | null>(null);
  const [sessionList, setSessionList] = useState<MobileSessionList | null>(null);
  const [workspaceFilter, setWorkspaceFilter] = useState<WorkspaceFilter | null>(null);
  const [sessionQuery, setSessionQuery] = useState('');
  const [sessionStatusFilter, setSessionStatusFilter] = useState<SessionStatusFilter>('all');
  const [manualSessionBrowsing, setManualSessionBrowsing] = useState(false);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const cacheScope = session ? mobileAccountScope(session) : null;
  const [cacheReadScope, setCacheReadScope] = useState<string | null>(null);
  const cacheReady = cacheScope === null || cacheReadScope === cacheScope;
  const fullLoadInFlightRef = useRef(false);
  const fullLoadGenerationRef = useRef(0);
  const loadingMoreRef = useRef(false);
  const lastFullRefreshRef = useRef(0);
  const [freshSessionLoad, setFreshSessionLoad] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  const sessionPageGenerationRef = useRef(0);
  const changeTab = (next: HomeTab) => {
    if (cacheScope) initialRestoreScopes.add(cacheScope);
    setManualSessionBrowsing(true);
    setTab(next);
  };

  const loadCompleteHomeSnapshot = useCallback(async (generation: number, overview: MobileAccessOverview, ownedDevices: MobileOwnedDeviceList) => {
    if (!cacheScope || workspaceFilter) return;
    try {
      const snapshot = await authorized((serverUrl, token) => getMobileSessions(serverUrl, token));
      if (generation !== fullLoadGenerationRef.current || workspaceFilter || snapshot.nextCursor !== undefined) return;
      const settlement = {
        overview: { status: 'fulfilled', value: overview },
        ownedDevices: { status: 'fulfilled', value: ownedDevices },
        sessions: { status: 'fulfilled', value: snapshot },
      } as const;
      if (shouldPersistMobileHomeSnapshot(settlement)) {
        await mobileCache.writeHome(cacheScope, { overview, ownedDevices, sessions: snapshot.sessions }, cacheGeneration).catch(() => undefined);
      }
    } catch {
      // A background cache refresh never replaces the visible paged result or turns into a page error.
    }
  }, [authorized, cacheGeneration, cacheScope, workspaceFilter]);

  const load = useCallback(
    async (mode: 'initial' | 'refresh' | 'silent' = 'silent') => {
      if (fullLoadInFlightRef.current) return;
      fullLoadInFlightRef.current = true;
      const generation = fullLoadGenerationRef.current;
      sessionPageGenerationRef.current += 1;
      setLoadingMore(false);
      loadingMoreRef.current = false;
      setLoading(true);
      if (mode === 'refresh') setRefreshing(true);
      try {
        const result = await settleMobileOverviewAndSessions(
          authorized((serverUrl, token) => getMobileAccessOverview(serverUrl, token)),
          authorized((serverUrl, token) => getMobileSessions(serverUrl, token, {
            deviceId: workspaceFilter?.deviceId,
            workspaceId: workspaceFilter?.workspaceId,
            limit: 50,
          })),
          {
            ownedDevices: (value) => { if (generation === fullLoadGenerationRef.current) setOwnedDevices(value); },
            overview: (value) => { if (generation === fullLoadGenerationRef.current) setOverview(value); },
            sessions: (value) => {
              if (generation !== fullLoadGenerationRef.current) return;
              sessionPageGenerationRef.current += 1;
              setSessionList(value);
            },
          },
          authorized((serverUrl, token) => getMobileOwnedDevices(serverUrl, token)),
        );
        if (generation === fullLoadGenerationRef.current) {
          if (result.overview.status === 'rejected') {
            setError(describeMobileApiError(result.overview.reason));
          } else if (result.ownedDevices.status === 'rejected') {
            setError(describeMobileApiError(result.ownedDevices.reason));
          } else if (result.sessions.status === 'rejected') {
            setError(describeMobileApiError(result.sessions.reason));
          } else {
            setError(null);
          }
        }
        if (result.sessions.status === 'fulfilled' && generation === fullLoadGenerationRef.current) {
          lastFullRefreshRef.current = Date.now();
          setFreshSessionLoad(true);
        }
        if (generation === fullLoadGenerationRef.current && !workspaceFilter && cacheScope && shouldPersistMobileHomeSnapshot(result)) {
          void mobileCache.writeHome(cacheScope, {
            overview: result.overview.value,
            ownedDevices: result.ownedDevices.value,
            sessions: result.sessions.value.sessions,
          }, cacheGeneration).catch(() => undefined);
        }
        if (generation === fullLoadGenerationRef.current && !workspaceFilter && result.overview.status === 'fulfilled'
          && result.ownedDevices.status === 'fulfilled' && result.sessions.status === 'fulfilled'
          && result.sessions.value.nextCursor !== undefined) {
          void loadCompleteHomeSnapshot(generation, result.overview.value, result.ownedDevices.value);
        }
      } catch (cause) {
        if (generation === fullLoadGenerationRef.current) setError(describeMobileApiError(cause));
      } finally {
        if (generation === fullLoadGenerationRef.current) {
          fullLoadInFlightRef.current = false;
          setLoading(false);
          setRefreshing(false);
        }
      }
    },
    [authorized, cacheGeneration, cacheScope, loadCompleteHomeSnapshot, workspaceFilter],
  );

  const loadAdditionalSessions = useCallback(async (requireAll: boolean) => {
    const initialCursor = sessionList?.nextCursor;
    if (!initialCursor || loadingMoreRef.current || fullLoadInFlightRef.current) return;
    loadingMoreRef.current = true;
    setLoadingMore(true);
    const generation = ++sessionPageGenerationRef.current;
    let cursor: string | undefined = initialCursor;
    try {
      do {
        const page = await authorized((serverUrl, token) => getMobileSessions(serverUrl, token, {
          deviceId: workspaceFilter?.deviceId,
          workspaceId: workspaceFilter?.workspaceId,
          limit: 50,
          cursor,
        }));
        if (generation !== sessionPageGenerationRef.current) return;
        setSessionList((current) => mergeMobileSessionPage(current, page, true));
        cursor = page.nextCursor;
      } while (requireAll && cursor);
    } catch (cause) {
      if (generation === sessionPageGenerationRef.current) setError(describeMobileApiError(cause));
    } finally {
      if (generation === sessionPageGenerationRef.current) {
        loadingMoreRef.current = false;
        setLoadingMore(false);
      }
    }
  }, [authorized, sessionList?.nextCursor, workspaceFilter]);

  const loadMoreSessions = useCallback(() => {
    void loadAdditionalSessions(false);
  }, [loadAdditionalSessions]);
  const requireAllSessions = useCallback(() => {
    void loadAdditionalSessions(true);
  }, [loadAdditionalSessions]);

  useEffect(() => {
    loadRef.current = load;
  }, [load]);
  const loadRef = useRef(load);

  useEffect(() => {
    lastFullRefreshRef.current = 0;
    fullLoadGenerationRef.current += 1;
    fullLoadInFlightRef.current = false;
    loadingMoreRef.current = false;
    sessionPageGenerationRef.current += 1;
    const timer = setTimeout(() => {
      setLoadingMore(false);
      setFreshSessionLoad(false);
    }, 0);
    return () => clearTimeout(timer);
  }, [cacheScope, workspaceFilter]);

  useEffect(() => {
    let active = true;
    if (!cacheScope) return;
    void mobileCache.readHome(cacheScope).then((cached) => {
      if (!active || !cached) return;
      setOverview(cached.overview);
      setOwnedDevices(cached.ownedDevices);
      setSessionList({ sessions: cached.sessions, warnings: [] });
      setLoading(false);
    }).catch(() => undefined).finally(() => {
      if (active) setCacheReadScope(cacheScope);
    });
    return () => { active = false; };
  }, [cacheScope]);

  useFocusEffect(
    useCallback(() => {
      if (cacheReady && lastFullRefreshRef.current > 0 && Date.now() - lastFullRefreshRef.current >= 30_000) void load('silent');
    }, [cacheReady, load]),
  );

  useEffect(() => {
    if (!cacheReady) return;
    const timer = setTimeout(() => void loadRef.current('initial'), 0);
    return () => clearTimeout(timer);
  }, [cacheReady, workspaceFilter]);

  const workspaces = useMemo<WorkspaceEntry[]>(() => {
    const result: WorkspaceEntry[] = [];
    for (const desktop of overview?.desktops ?? []) {
      if (desktop.grant?.status !== 'active') continue;
      for (const workspace of desktop.grant.workspaces) {
        result.push({
          ...workspace,
          deviceId: desktop.deviceId,
          deviceName: desktop.deviceName,
          online: desktop.online,
          scopes: workspace.scopes ?? [],
        });
      }
    }
    return result;
  }, [overview]);

  const devices = useMemo(
    () => mergeMobileHomeDevices(ownedDevices?.devices ?? [], overview?.desktops ?? []),
    [ownedDevices, overview],
  );
  const newSessionAction = useMemo(
    () => resolveMobileNewSessionAction(devices, workspaceFilter ?? {
      deviceId: lastSession?.deviceId,
      workspaceId: lastSession?.workspaceId,
    }, workspaceFilter !== null),
    [devices, lastSession, workspaceFilter],
  );
  const openNewSession = useCallback(() => {
    const target = newSessionAction.target;
    if (!target) return;
    router.push({ pathname: '/new-session', params: target });
  }, [newSessionAction.target, router]);


  const openSession = useCallback((sessionItem: MobileSession, replace = false) => {
    rememberSession(sessionItem);
    const route = {
      pathname: '/session/[sessionId]' as const,
      params: {
        sessionId: sessionItem.sessionId,
        deviceId: sessionItem.deviceId,
        workspaceId: sessionItem.workspaceId,
        title: sessionItem.title,
        deviceName: sessionItem.deviceName,
        workspaceName: sessionItem.workspaceName,
        scopes: JSON.stringify(sessionItem.scopes),
      },
    };
    if (replace) router.replace(route);
    else router.push(route);
  }, [rememberSession, router]);
  const restoreRequired = cacheScope !== null && shouldAttemptInitialSessionRestore({
    tab,
    hasExplicitTab: params.tab !== undefined,
    manualSessionBrowsing,
    hasWorkspaceFilter: workspaceFilter !== null,
    alreadyRestored: cacheScope !== null && initialRestoreScopes.has(cacheScope),
  });
  useEffect(() => {
    if (!restoreRequired || loading || !freshSessionLoad) return;
    if (cacheScope) initialRestoreScopes.add(cacheScope);
    if (!sessionList?.sessions.length) return;
    const target = lastSession && sessionList.sessions.find((item) => item.sessionId === lastSession.sessionId && item.deviceId === lastSession.deviceId);
    openSession(target ?? sessionList.sessions[0], true);
  }, [cacheScope, freshSessionLoad, lastSession, loading, openSession, restoreRequired, sessionList]);
  const restorePending = restoreRequired && (loading || (freshSessionLoad && (sessionList?.sessions.length ?? 0) > 0));

  if (!session) return null;

  return (
    <View style={[styles.page, { backgroundColor: theme.background }]}>
      <View style={[styles.body, { paddingTop: insets.top }]}>
        {error ? (
          <Pressable
            accessibilityRole="button"
            onPress={() => void load('refresh')}
            style={[styles.banner, { backgroundColor: theme.warningSoft, borderColor: theme.warning }]}
          >
            <Text style={[styles.bannerText, { color: theme.warning }]}>{error}</Text>
            <Text style={[styles.bannerAction, { color: theme.warning }]}>重试</Text>
          </Pressable>
        ) : null}

        {pendingCount > 0 ? (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={`${pendingCount} 个待处理的审批或提问`}
            onPress={openInteractions}
            style={[styles.banner, { backgroundColor: theme.accentSoft, borderColor: theme.accent }]}
          >
            <Text style={[styles.bannerText, { color: theme.accent }]}>
              {pendingCount} 个待处理的审批或提问
            </Text>
            <Text style={[styles.bannerAction, { color: theme.accent }]}>去处理</Text>
          </Pressable>
        ) : null}

        {restorePending || (loading && !overview && !ownedDevices) ? (
          <View style={styles.loading}>
            <ActivityIndicator color={theme.accent} />
            <Text style={[styles.loadingText, { color: theme.textSecondary }]}>正在同步权限与会话…</Text>
          </View>
        ) : tab === 'sessions' ? (
          <SessionsTab
            sessions={sessionList?.sessions ?? []}
            warnings={sessionList?.warnings ?? []}
            workspaceCount={workspaces.length}
            workspaceFilter={workspaceFilter}
            onClearFilter={() => {
              setWorkspaceFilter(null);
              setManualSessionBrowsing(true);
            }}
            onOpenSession={openSession}
            newSessionAction={newSessionAction}
            onNewSession={openNewSession}
            refreshing={refreshing}
            onRefresh={() => void load('refresh')}
            loading={loading}
            hasMore={sessionList?.nextCursor !== undefined}
            loadingMore={loadingMore}
            onLoadMore={loadMoreSessions}
            onRequireAll={requireAllSessions}
            query={sessionQuery}
            onQueryChange={setSessionQuery}
            filter={sessionStatusFilter}
            onFilterChange={setSessionStatusFilter}
          />
        ) : tab === 'interactions' ? (
          <InteractionsScreen embedded />
        ) : tab === 'devices' ? (
          <DevicesTab
            desktops={devices}
            onOpenSessions={(deviceId) => {
              setManualSessionBrowsing(true);
              setWorkspaceFilter({
                deviceId,
                label: devices.find((device) => device.deviceId === deviceId)?.deviceName ?? '设备',
              });
              setTab('sessions');
            }}
            refreshing={refreshing}
            onRefresh={() => void load('refresh')}
          />
        ) : (
          <ProfileTab
            session={session}
            desktopCount={devices.length}
            workspaceCount={workspaces.length}
            onDisconnect={disconnect}
            onRepair={() =>
              router.navigate({ pathname: '/connect', params: { server: session.serverUrl } })
            }
          />
        )}
      </View>
      <TabBar active={tab} onChange={changeTab} badge={pendingCount} />
    </View>
  );
}

const styles = StyleSheet.create({
  page: {
    flex: 1,
  },
  body: {
    flex: 1,
  },
  banner: {
    marginHorizontal: 20,
    marginTop: 10,
    borderWidth: 1,
    borderRadius: 12,
    paddingHorizontal: 12,
    paddingVertical: 9,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 12,
  },
  bannerText: {
    flex: 1,
    fontSize: Typography.secondary,
    lineHeight: 20,
  },
  bannerAction: {
    fontSize: Typography.body,
    lineHeight: 20,
    fontWeight: '700',
  },
  loading: {
    flex: 1,
    alignItems: 'center',
    justifyContent: 'center',
    gap: 12,
  },
  loadingText: {
    fontSize: Typography.body,
    lineHeight: 20,
  },
});

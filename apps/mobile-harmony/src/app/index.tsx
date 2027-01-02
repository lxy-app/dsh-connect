import { useFocusEffect, useLocalSearchParams, useRouter } from 'expo-router';
import { useCallback } from 'react';
import { ActivityIndicator, StyleSheet, View } from 'react-native';

import { restoreSessionSelection, sessionRouteParams } from '@shared/lib/session-restore';
import { workspaceOrderStorage } from '@/lib/workspace-order-storage';
import { getMobileSessions } from '@/lib/mobile-api';
import type { HomeTab } from '@/components/tab-bar';
import { WelcomeScreen } from '@/features/onboarding/welcome-screen';
import { useAppTheme } from '@/hooks/use-app-theme';
import { useMobileSession } from '@/providers/mobile-session-provider';

export default function IndexScreen() {
  const theme = useAppTheme();
  const { status, session, authorized } = useMobileSession();
  const router = useRouter();
  const { tab } = useLocalSearchParams<{ tab?: HomeTab }>();
  useFocusEffect(useCallback(() => {
    if (status !== 'paired' || !session) return;
    let active = true;
    void restoreSessionSelection(workspaceOrderStorage, session, (target) =>
      authorized((url, token) => getMobileSessions(url, token, target)),
    ).then((item) => {
      if (!active) return;
      const params = { tab: tab ?? 'sessions' };
      if (item) router.replace({ pathname: '/session/[sessionId]', params: { ...sessionRouteParams(item), ...params } });
      else router.replace({ pathname: '/new-session', params });
    });
    return () => { active = false; };
  }, [authorized, router, session, status, tab]));

  if (status === 'loading' || session) {
    return (
      <View style={[styles.loading, { backgroundColor: theme.background }]}>
        <ActivityIndicator color={theme.accent} />
      </View>
    );
  }

  return <WelcomeScreen />;
}

const styles = StyleSheet.create({
  loading: {
    flex: 1,
    alignItems: 'center',
    justifyContent: 'center',
  },
});

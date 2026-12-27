import { useCallback, useEffect, useRef, useState } from 'react';
import { adminApi, ApiError } from '../api/client';
import type { AdminPreviewWorkerMetrics } from '../api/client';
import { isPreviewWorkerMetricsResponse } from '../api/previewWorkerMetrics';

const WORKER_METRICS_POLL_INTERVAL_MS = 10_000;
const WORKER_METRICS_STALE_MS = 30_000;
const WORKER_METRICS_TIMEOUT_MS = 5_000;

export type PreviewWorkerMetricsErrorKind = 'unavailable' | 'forbidden' | 'unauthorized' | null;
export type PreviewWorkerTerminalStatus = 'not_configured' | 'unsupported' | null;

export interface PreviewWorkerMetricsPolling {
  metrics: AdminPreviewWorkerMetrics | null;
  initialLoading: boolean;
  refreshing: boolean;
  error: PreviewWorkerMetricsErrorKind;
  terminalStatus: PreviewWorkerTerminalStatus;
  stale: boolean;
  refresh: () => Promise<void>;
}

/**
 * Preview Worker dedicated polling state machine.
 *
 * Intentionally separate from the Server metrics polling in SettingsPage:
 * own state, AbortController, in-flight Promise, timers and monotonic lastSuccess.
 */
export function usePreviewWorkerMetricsPolling(canView: boolean): PreviewWorkerMetricsPolling {
  const [metrics, setMetrics] = useState<AdminPreviewWorkerMetrics | null>(null);
  const [initialLoading, setInitialLoading] = useState(canView);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState<PreviewWorkerMetricsErrorKind>(null);
  const [terminalStatus, setTerminalStatus] = useState<PreviewWorkerTerminalStatus>(null);
  const [stale, setStale] = useState(false);

  const canViewRef = useRef(canView);
  canViewRef.current = canView;
  const mountedRef = useRef(false);
  const controllerRef = useRef<AbortController | null>(null);
  const inFlightRef = useRef<Promise<void> | null>(null);
  const pollTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const staleTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const lastSuccessMonoRef = useRef<number | null>(null);
  // Unified stop flag shared by not_configured / unsupported; only ok/warming_up clears it.
  const terminalStopRef = useRef(false);
  const authBlockedRef = useRef(false);
  const fetchRef = useRef<() => Promise<void>>(() => Promise.resolve());

  const clearPollTimer = useCallback(() => {
    if (pollTimerRef.current !== null) {
      clearTimeout(pollTimerRef.current);
      pollTimerRef.current = null;
    }
  }, []);

  const clearStaleTimer = useCallback(() => {
    if (staleTimerRef.current !== null) {
      clearTimeout(staleTimerRef.current);
      staleTimerRef.current = null;
    }
  }, []);

  const abortInFlightRequest = useCallback(() => {
    if (controllerRef.current) {
      controllerRef.current.abort();
      controllerRef.current = null;
    }
    inFlightRef.current = null;
  }, []);

  const scheduleStaleCheck = useCallback(() => {
    clearStaleTimer();
    if (!mountedRef.current || lastSuccessMonoRef.current === null) return;
    if (document.visibilityState === 'hidden') return;

    const tick = () => {
      staleTimerRef.current = null;
      if (!mountedRef.current || lastSuccessMonoRef.current === null) return;
      if (document.visibilityState === 'hidden') return;
      const elapsed = performance.now() - lastSuccessMonoRef.current;
      const isStale = elapsed > WORKER_METRICS_STALE_MS;
      setStale(isStale);
      const nextDelay = isStale ? 1_000 : Math.min(1_000, Math.max(100, WORKER_METRICS_STALE_MS - elapsed + 10));
      staleTimerRef.current = setTimeout(tick, nextDelay);
    };

    const elapsed = performance.now() - lastSuccessMonoRef.current;
    staleTimerRef.current = setTimeout(tick, Math.min(1_000, Math.max(100, WORKER_METRICS_STALE_MS - elapsed + 10)));
  }, [clearStaleTimer]);

  const schedulePoll = useCallback(() => {
    clearPollTimer();
    if (!mountedRef.current || !canViewRef.current) return;
    if (document.visibilityState === 'hidden') return;
    if (terminalStopRef.current || authBlockedRef.current) return;
    pollTimerRef.current = setTimeout(() => {
      pollTimerRef.current = null;
      void fetchRef.current();
    }, WORKER_METRICS_POLL_INTERVAL_MS);
  }, [clearPollTimer]);

  const fetchWorkerMetrics = useCallback((): Promise<void> => {
    if (!canViewRef.current) return Promise.resolve();
    if (inFlightRef.current) return inFlightRef.current;

    const controller = new AbortController();
    controllerRef.current = controller;
    setRefreshing(true);

    // Frontend fallback abort so a hung HTTP request never blocks future polls.
    let timedOut = false;
    const timeoutTimer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, WORKER_METRICS_TIMEOUT_MS);

    const requestPromise = adminApi.previewWorkerMetrics(controller.signal)
      .then((payload: unknown) => {
        if (!mountedRef.current || !canViewRef.current) return;
        if (controller.signal.aborted && !timedOut) return;
        if (!isPreviewWorkerMetricsResponse(payload)) {
          throw new Error('Invalid preview worker metrics response');
        }
        if (payload.status === 'not_configured') {
          terminalStopRef.current = true;
          clearPollTimer();
          setTerminalStatus('not_configured');
          setError(null);
          setStale(false);
          return;
        }
        if (payload.status === 'unsupported') {
          terminalStopRef.current = true;
          clearPollTimer();
          setTerminalStatus('unsupported');
          setError(null);
          setStale(false);
          return;
        }

        // Only ok / warming_up clear stop flags and advance lastSuccessMono.
        terminalStopRef.current = false;
        authBlockedRef.current = false;
        lastSuccessMonoRef.current = performance.now();
        setMetrics(payload);
        setTerminalStatus(null);
        setError(null);
        setStale(false);
      })
      .catch((cause: unknown) => {
        if (!mountedRef.current || !canViewRef.current) return;
        if (controller.signal.aborted && !timedOut) return;
        if (cause instanceof ApiError && cause.status === 401) {
          // Global onUnauthorized already handles session teardown.
          authBlockedRef.current = true;
          clearPollTimer();
          clearStaleTimer();
          setError('unauthorized');
          return;
        }
        if (cause instanceof ApiError && cause.status === 403) {
          authBlockedRef.current = true;
          clearPollTimer();
          clearStaleTimer();
          setError('forbidden');
          return;
        }
        if (cause instanceof ApiError && cause.status === 404) {
          // Route-level plain-text 404 (Go Server / health-only / older Rust Server).
          terminalStopRef.current = true;
          clearPollTimer();
          setTerminalStatus('unsupported');
          setError(null);
          setStale(false);
          return;
        }

        // 503 preview_worker_metrics_unavailable, network error, frontend timeout
        // or invalid payload: keep previous values, never touch Server lastSuccess.
        setError('unavailable');
        if (lastSuccessMonoRef.current !== null) {
          setStale(performance.now() - lastSuccessMonoRef.current > WORKER_METRICS_STALE_MS);
        }
      })
      .finally(() => {
        clearTimeout(timeoutTimer);
        if (inFlightRef.current === requestPromise) inFlightRef.current = null;
        if (controllerRef.current === controller) controllerRef.current = null;
        if (!mountedRef.current) return;
        if (!controller.signal.aborted || timedOut) {
          setInitialLoading(false);
        }
        if (inFlightRef.current === null) {
          setRefreshing(false);
        }
        if (terminalStopRef.current || authBlockedRef.current) {
          clearStaleTimer();
        } else {
          scheduleStaleCheck();
        }
        schedulePoll();
      });

    inFlightRef.current = requestPromise;
    return requestPromise;
  }, [clearPollTimer, clearStaleTimer, schedulePoll, scheduleStaleCheck]);

  fetchRef.current = fetchWorkerMetrics;

  useEffect(() => {
    if (!canView) {
      abortInFlightRequest();
      clearPollTimer();
      clearStaleTimer();
      lastSuccessMonoRef.current = null;
      terminalStopRef.current = false;
      authBlockedRef.current = false;
      setMetrics(null);
      setInitialLoading(true);
      setRefreshing(false);
      setError(null);
      setTerminalStatus(null);
      setStale(false);
      return;
    }

    mountedRef.current = true;
    terminalStopRef.current = false;
    authBlockedRef.current = false;
    lastSuccessMonoRef.current = null;

    const handleVisibilityChange = () => {
      if (document.visibilityState === 'hidden') {
        clearPollTimer();
        clearStaleTimer();
        abortInFlightRequest();
        return;
      }
      if (!canViewRef.current) return;
      if (!terminalStopRef.current && !authBlockedRef.current) {
        void fetchWorkerMetrics();
      }
    };

    document.addEventListener('visibilitychange', handleVisibilityChange);
    void fetchWorkerMetrics();

    return () => {
      mountedRef.current = false;
      document.removeEventListener('visibilitychange', handleVisibilityChange);
      clearPollTimer();
      clearStaleTimer();
      abortInFlightRequest();
      terminalStopRef.current = false;
      authBlockedRef.current = false;
    };
  }, [
    abortInFlightRequest,
    canView,
    clearPollTimer,
    clearStaleTimer,
    fetchWorkerMetrics,
  ]);

  return {
    metrics,
    initialLoading,
    refreshing,
    error,
    terminalStatus,
    stale,
    refresh: fetchWorkerMetrics,
  };
}

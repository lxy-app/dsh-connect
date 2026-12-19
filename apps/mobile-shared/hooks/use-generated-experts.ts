import { useCallback, useEffect, useRef, useState } from 'react';

import type { MobileGeneratedExpertList } from '../types/mobile';

/**
 * Loads the desktop-local expert directory on demand when the picker opens.
 * The target key reset prevents one device/workspace result from being shown
 * under another selection.
 */
export function useGeneratedExperts(input: {
  readonly targetKey: string | null;
  readonly load: (() => Promise<MobileGeneratedExpertList>) | null;
  readonly describeError: (cause: unknown) => string;
}) {
  const { targetKey, load, describeError } = input;
  const [loaded, setLoaded] = useState<{
    readonly target: string | null;
    readonly data: MobileGeneratedExpertList | null;
    readonly error: string | null;
  }>({ target: targetKey, data: null, error: null });
  const [refreshingTarget, setRefreshingTarget] = useState<string | null>(null);
  const generationRef = useRef(0);
  const activeRef = useRef(true);
  const loadRef = useRef(load);
  const describeRef = useRef(describeError);
  const targetRef = useRef(targetKey);
  loadRef.current = load;
  describeRef.current = describeError;

  useEffect(() => {
    activeRef.current = true;
    return () => {
      activeRef.current = false;
      generationRef.current += 1;
    };
  }, []);
  targetRef.current = targetKey;

  const refresh = useCallback(async () => {
    const target = targetRef.current;
    const loadCurrent = loadRef.current;
    if (!loadCurrent) {
      generationRef.current += 1;
      setLoaded({ target, data: null, error: null });
      setRefreshingTarget(null);
      return;
    }
    const generation = ++generationRef.current;
    setRefreshingTarget(target);
    try {
      const next = await loadCurrent();
      if (!activeRef.current || generationRef.current !== generation) return;
      setLoaded({ target, data: next, error: null });
    } catch (cause) {
      if (!activeRef.current || generationRef.current !== generation) return;
      const message = describeRef.current(cause);
      setLoaded((current) => ({
        target,
        data: current.target === target ? current.data : null,
        error: message,
      }));
    } finally {
      if (activeRef.current && generationRef.current === generation) setRefreshingTarget(null);
    }
  }, []);

  const data = loaded.target === targetKey ? loaded.data : null;
  const error = loaded.target === targetKey ? loaded.error : null;
  const refreshing = refreshingTarget === targetKey;
  return {
    data,
    loading: refreshing && data === null,
    refreshing,
    error,
    refresh,
  };
}

import { useCallback, useEffect, useRef, useState } from 'react';

import { nextQueuePollMs, type QueueAction, type QueueItem } from '../lib/session-queue';

// The enclosing session screen is keyed by device, workspace and session.
export function useSessionQueue(
  read: () => Promise<QueueItem[]>,
  update: (id: string, action: QueueAction) => Promise<void>,
  enabled: boolean,
  running: boolean,
) {
  const [items, setItems] = useState<QueueItem[]>([]);
  const [busy, setBusy] = useState<{ id: string; action: QueueAction } | null>(null);
  const [stale, setStale] = useState(false);
  const version = useRef(0);
  const locked = useRef(false);
  const mounted = useRef(true);
  const readSucceeded = useRef(false);
  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; version.current++; };
  }, []);
  useEffect(() => { readSucceeded.current = false; }, [enabled]);

  const refresh = useCallback(async (): Promise<QueueItem[]> => {
    const current = ++version.current;
    try {
      const next = await read();
      if (mounted.current && version.current === current) {
        readSucceeded.current = true;
        setItems(next);
        setStale(false);
        return next;
      }
      throw new Error('Queue snapshot superseded');
    } catch (error) {
      if (mounted.current && version.current === current) {
        setStale(true);
        if (typeof error === 'object' && error && 'code' in error && ['forbidden', 'unauthorized'].includes(String(error.code))) setItems([]);
      }
      throw error;
    }
  }, [read]);

  const poll = running || items.length > 0;
  useEffect(() => {
    if (!enabled) return;
    let disposed = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const sync = async () => {
      let error: unknown;
      try {
        await refresh();
      } catch (cause) {
        error = cause;
      } finally {
        const delay = nextQueuePollMs({ running, itemCount: items.length, readSucceeded: readSucceeded.current, error });
        if (!disposed && delay !== null) timer = setTimeout(() => void sync(), delay);
      }
    };
    void sync();
    return () => { disposed = true; clearTimeout(timer); };
  }, [enabled, poll, refresh]);

  const act = useCallback(async (id: string, action: QueueAction) => {
    if (locked.current || stale) return;
    locked.current = true;
    setBusy({ id, action });
    try {
      await update(id, action);
      version.current++;
      if (mounted.current) setItems((current) => current.filter((item) => item.id !== id));
    } finally {
      if (mounted.current) {
        await refresh().catch(() => {});
        locked.current = false;
        if (mounted.current) setBusy(null);
      }
    }
  }, [refresh, stale, update]);
  return { items, refresh, busy, act, stale };
}

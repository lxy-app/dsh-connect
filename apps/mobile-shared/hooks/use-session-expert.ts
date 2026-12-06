import { useCallback, useEffect, useRef, useState } from 'react';

import type { SessionExpert } from '../types/mobile';

export type SessionExpertState = { expert: SessionExpert | null; loaded: boolean };
type Fetcher = (sessionId: string, deviceId: string, workspaceId: string) => Promise<SessionExpert>;

/** Initial/manual Host projection reads; accepted responses never enter this state directly. */
export function useSessionExpert(
  sessionId: string,
  deviceId: string,
  workspaceId: string,
  fetcher: Fetcher,
): [SessionExpertState, () => Promise<SessionExpert | null>] {
  const identity = `${sessionId}\u0000${deviceId}\u0000${workspaceId}`;
  const [state, setState] = useState<{ identity: string; value: SessionExpertState }>({
    identity,
    value: { expert: null, loaded: false },
  });
  const generationRef = useRef(0);
  const identityRef = useRef(identity);

  useEffect(() => {
    if (identityRef.current === identity) return;
    identityRef.current = identity;
    generationRef.current += 1;
    setState({ identity, value: { expert: null, loaded: false } });
  }, [identity]);

  const load = useCallback(async (): Promise<SessionExpert | null> => {
    const generation = ++generationRef.current;
    const requestIdentity = identityRef.current;
    try {
      const expert = await fetcher(sessionId, deviceId, workspaceId);
      if (generationRef.current !== generation || identityRef.current !== identity || requestIdentity !== identity) return null;
      setState({ identity, value: { expert, loaded: true } });
      return expert;
    } catch {
      if (generationRef.current !== generation || identityRef.current !== identity || requestIdentity !== identity) return null;
      setState({ identity, value: { expert: null, loaded: true } });
      return null;
    }
  }, [deviceId, fetcher, identity, sessionId, workspaceId]);

  useEffect(() => {
    void load();
  }, [load]);

  const refresh = useCallback(() => load(), [load]);

  return [state.identity === identity ? state.value : { expert: null, loaded: false }, refresh];
}

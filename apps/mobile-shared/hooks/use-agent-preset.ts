import { useCallback, useEffect, useRef, useState } from 'react';

import type { MobileSessionPreset } from '../types/mobile';

export type AgentPresetState = {
  /** The resolved preset value, or undefined when not yet known. */
  preset: 'standard' | 'cordis' | 'ptc' | undefined;
  /** Whether the first preset query has completed (successfully or not). */
  loaded: boolean;
};

export type AgentPresetActions = RefreshAgentPreset;

/** Stable function type used by the two chat screens' transcript loaders. */
export type RefreshAgentPreset = () => void;

type Fetcher = (
  sessionId: string,
  deviceId: string,
  workspaceId: string,
) => Promise<MobileSessionPreset>;

/**
 * Fetches and tracks the agent preset for the current session.
 *
 * - Fetches once on mount (when sessionId/deviceId/workspaceId are stable).
 * - Does NOT poll on a timer; call `refresh()` on manual refresh only.
 * - Ignores stale responses when session identity changes mid-flight.
 */
export function useAgentPreset(
  sessionId: string,
  deviceId: string,
  workspaceId: string,
  fetcher: Fetcher,
): [AgentPresetState, AgentPresetActions] {
  const identity = `${sessionId}:${deviceId}:${workspaceId}`;
  const [state, setState] = useState<{ identity: string; value: AgentPresetState }>({
    identity,
    value: { preset: undefined, loaded: false },
  });
  const generationRef = useRef(0);
  const identityRef = useRef(identity);

  // Reset from an effect, never during render. Until it runs, the derived state
  // below still hides the previous session's preset.
  useEffect(() => {
    if (identityRef.current === identity) return;
    identityRef.current = identity;
    generationRef.current += 1;
    setState({ identity, value: { preset: undefined, loaded: false } });
  }, [identity]);

  const load = useCallback(async () => {
    // Every request gets its own generation: a slower earlier response must not
    // overwrite a later manual refresh of the same session.
    const gen = ++generationRef.current;
    const requestIdentity = identityRef.current;
    try {
      const result = await fetcher(sessionId, deviceId, workspaceId);
      // Ignore if session changed or a newer request started while fetching.
      if (generationRef.current !== gen || identityRef.current !== identity || requestIdentity !== identity) return;
      setState({
        identity,
        value: {
          preset: result.status === 'ready' ? result.agentPreset : undefined,
          loaded: true,
        },
      });
    } catch {
      if (generationRef.current !== gen || identityRef.current !== identity || requestIdentity !== identity) return;
      setState({ identity, value: { preset: undefined, loaded: true } });
    }
  }, [sessionId, deviceId, workspaceId, fetcher, identity]);

  // Initial fetch on mount and after an identity change.
  useEffect(() => {
    void load();
  }, [load]);

  const refresh = useCallback(() => {
    void load();
  }, [load]);

  // Both tuple entries keep stable references between unrelated renders. In
  // particular, the caller can safely use `refresh` in its transcript loader.
  return [state.identity === identity ? state.value : { preset: undefined, loaded: false }, refresh];
}

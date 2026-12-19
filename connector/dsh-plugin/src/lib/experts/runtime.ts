import type {
  ExpertHostAgent, ExpertHostSession, HostContext, HostExpertAgentLoop, RuntimeHostContext,
  SessionProjectionsValue, WorkspaceRegistry,
} from '../../host-api.js';
import type { SessionExpertGetResult } from '../../types.js';
import { isRecord } from '../../types.js';
import { protocolError } from '../request-cache.js';
import { ExpertLocalStore } from './store.js';
import type { ExpertProjectionFact, ExpertWireView } from './projection.js';
import {
  EXPERT_PROJECTION, foldLog, projectionDefinition, readWireView, selectionIdentity,
} from './projection.js';
import {
  EXPERT_GUARD_ID, PRESELECT_PROJECTION, foldPreselect, emptyPreselectState,
  preselectProjectionDefinition, readPreselectState,
} from './preselect.js';
import type { PreselectState } from './preselect.js';

export type ExpertHostContext = RuntimeHostContext & Pick<HostContext,
  'sessionProjections' | 'storageDomain' | 'sessions' | 'systemPrompt' | 'on' | 'effect'>;

interface ReadyProjection {
  stateOf(session: ExpertHostSession): unknown;
  dispose(): Promise<void>;
}

export class ExpertRuntime {
  readonly #ready: Promise<void>;
  #store: ExpertLocalStore | null = null;
  #projection: ReadyProjection | null = null;
  #preselectProjection: ReadyProjection | null = null;
  #native = false;
  #initError: unknown = null;
  #disposed = false;

  constructor(
    private readonly ctx: ExpertHostContext,
    private readonly workspaces: WorkspaceRegistry,
  ) {
    this.#ready = this.initialize();
    const section = ctx.systemPrompt?.section({
      name: 'dsh-connect:expert-role', order: 500, interpolate: false,
      text: ({ agent }) => agent ? this.roleText(agent) : '',
    });
    if (section) ctx.effect(() => section, 'dsh-connect: expert role');
    const preStep = ctx.on?.('agent/pre-step', (async ({ agent }: { agent: ExpertHostAgent }, next: () => Promise<unknown>) => {
      const original = await next();
      if (!isRecord(original) || original.kind !== 'enter') return original;
      // A retired Session may already have reached the Host via native Send.
      // Do not let its old role or an unclassified input reach the model.
      const historical = this.state(agent.session);
      if (!legacyExpertSessionSafe(historical, this.preselectState(agent.session))) {
        return { kind: 'reject' };
      }
      return original;
    }) as never);
    if (preStep) ctx.effect(() => preStep, 'dsh-connect: expert pre-step');
    // Retired global /expert and expert-preselect commands are not registered.
    // Their historical command/run facts are still folded by the projections.

  }

  async ready(): Promise<void> {
    await this.#ready;
    if (this.#initError) throw this.#initError;
    if (this.#disposed || !this.#store || !this.#projection) throw protocolError('expert_unsupported_host', 'Expert Host runtime unavailable');
  }

  async dispose(): Promise<void> {
    this.#disposed = true;
    await this.#ready;
    await Promise.all([this.#projection?.dispose(), this.#preselectProjection?.dispose(), this.#store?.close()]);
  }

  async listDrafts() { await this.ready(); return this.#store!.drafts(); }

  async getSession(sessionId: string, workspaceId?: string, signal?: AbortSignal): Promise<SessionExpertGetResult> {
    await this.ready();
    const actualWorkspace = await this.requireWorkspaceForRead(sessionId, workspaceId, signal);
    const projection = await this.ctx.sessionController.projections({ sessionId }, signal ?? new AbortController().signal);
    const result = sessionProjectionResult(sessionId, actualWorkspace, projection);
    if (result.status !== 'ready') return result;
    try {
      if (!projection || projection.kind !== 'sequenced') throw new Error('Unsequenced projection');
      const native = readPreselectState(projection.values[PRESELECT_PROJECTION]);
      if (!this.#native) {
        return hasRetiredPreselectHistory(native)
          ? { ...result, status: 'unknown', error: 'legacy_expert_retired' }
          : result;
      }
      return { ...result, native: { available: true, selected: native.selected?.expert ?? null,
        selectionSeq: native.selected?.seq ?? null, required: native.requiredGuardIds.includes(EXPERT_GUARD_ID),
        unknown: native.unknown || Object.keys(native.malformedRuns).length > 0
          || Object.values(native.requests).some((entry) => entry.status === 'pending'),
        ...(native.selected ? { requestId: native.selected.requestId } : {}) } };
    } catch { return { ...result, status: 'unknown', error: 'expert_selection_unknown' }; }
  }

  /** Retired legacy Sessions stay read-only, including unresolved commands not present in the wire view. */
  async assertOrdinaryPromptAllowed(sessionId: string, workspaceId: string, signal: AbortSignal): Promise<void> {
    await this.ready();
    this.requireWorkspace(sessionId, workspaceId);
    signal.throwIfAborted();
    const resolved = await this.ctx.sessionController.resolveAgent(sessionId);
    if ('error' in resolved || resolved.agent.id !== sessionId) {
      throw protocolError('expert_selection_unknown', 'Cannot verify retired Expert Session before sending');
    }
    const agent = resolved.agent as unknown as ExpertHostAgent;
    if (!agent.session || agent.session.id !== sessionId) {
      throw protocolError('expert_selection_unknown', 'Retired Expert Session identity changed');
    }
    let historical: ExpertProjectionFact;
    try { historical = this.state(agent.session); }
    catch { throw protocolError('expert_selection_unknown', 'Cannot read retired Expert Session facts'); }
    if (!legacyExpertSessionSafe(historical, this.preselectState(agent.session))) {
      throw protocolError('legacy_expert_retired', 'This Session contains retired Expert facts; start a new ordinary Session');
    }
    signal.throwIfAborted();
    this.requireWorkspace(sessionId, workspaceId);
  }

  /** Read-only same-ID recovery; absence is never permission to resend with another ID. */
  async reconcilePrompt(sessionId: string, requestId: string): Promise<{ status: 'accepted' | 'unknown' | 'absent' }> {
    await this.ready();
    this.requireWorkspace(sessionId);
    const resolved = await this.ctx.sessionController.resolveAgent(sessionId);
    if ('error' in resolved) return { status: 'unknown' };
    const agent = resolved.agent as unknown as ExpertHostAgent;
    if (agent.id !== sessionId || agent.session?.id !== sessionId) return { status: 'unknown' };
    const state = this.state(agent.session);
    const entry = Object.hasOwn(state.requests, requestId) ? state.requests[requestId] : undefined;
    if (!entry) return { status: 'absent' };
    if (!entry.conflict && entry.admittedSeq !== null && entry.admittedSeq >= state.inheritedEventCount
      && entry.observedMessageId === entry.targetMessageId) {
      try {
        if (!await this.ctx.sessions!.flush(agent.session)) return { status: 'unknown' };
      } catch { return { status: 'unknown' }; }
      try { this.requireWorkspace(sessionId); } catch { return { status: 'unknown' }; }
      const verified = this.state(agent.session).requests[requestId];
      return { status: verified?.admittedSeq === entry.admittedSeq && verified.targetMessageId === entry.targetMessageId
        && verified.observedMessageId === entry.targetMessageId && !verified.conflict ? 'accepted' : 'unknown' };
    }
    return { status: 'unknown' };
  }

  private preselectState(session: ExpertHostSession): PreselectState {
    if (this.#preselectProjection) return readPreselectState(this.#preselectProjection.stateOf(session));
    return session.snapshotEvents().reduce<PreselectState>(foldPreselect, emptyPreselectState());
  }

  private checkNative(agent: ExpertHostAgent): void {
    const state = this.preselectState(agent.session);
    if (state.unknown || Object.keys(state.malformedRuns).length
      || Object.values(state.requests).some((entry) => entry.status === 'pending')) {
      throw protocolError('expert_selection_unknown', 'Expert selection is unresolved; recover it manually before sending');
    }
    const selectedRequest = state.selected && state.requests[state.selected.requestId];
    if (state.selected && !selectedRequest) throw protocolError('expert_selection_unknown', 'Expert selection fact is incomplete');
    this.requireWorkspace(agent.id, selectedRequest?.intent.workspaceId);
    if (state.requiredGuardIds.includes(EXPERT_GUARD_ID)) {
      if (!state.selected?.expert) throw protocolError('expert_selection_unknown', 'Required expert selection is missing');
      if (!this.#store) throw protocolError('expert_unavailable', 'Expert storage is unavailable');
      this.#store.roleFor(state.selected.expert);
    } else if (state.selected?.expert) {
      // Never let a selected expert silently run as a standard assistant.
      throw protocolError('expert_selection_unknown', 'Expert selection has no durable admission requirement');
    }
    if (!state.selected) {
      const legacy = this.state(agent.session).view.selected?.expert;
      if (legacy) {
        if (!this.#store) throw protocolError('expert_unavailable', 'Expert storage is unavailable');
        this.#store.roleFor(legacy);
      }
    }
  }

  private async initialize(): Promise<void> {
    try {
      if (!this.ctx.storageDomain || !this.ctx.sessionProjections || !this.ctx.sessions
        || !this.ctx.systemPrompt) throw protocolError('expert_unsupported_host', 'Host lacks historical expert services');
      const [store, projection] = await Promise.all([
        ExpertLocalStore.open(this.ctx.storageDomain), this.ctx.sessionProjections.register(projectionDefinition()),
      ]);
      if (this.#disposed) { await Promise.all([store.close(), projection.dispose()]); return; }
      this.#store = store; this.#projection = projection;
      // History remains authoritative even when 0.3 removed the retired guard APIs.
      this.#preselectProjection = await this.ctx.sessionProjections.register(preselectProjectionDefinition());
      const loop = this.ctx.get?.('agentLoop') as HostExpertAgentLoop | undefined;
      const controller = this.ctx.sessionController;
      if (typeof controller.registerPromptGuard === 'function' && typeof controller.setRequiredPromptGuards === 'function'
        && typeof loop?.registerClaimGuard === 'function' && typeof loop.wakePending === 'function') {
        this.ctx.effect(() => controller.registerPromptGuard!(EXPERT_GUARD_ID, (agent) => this.checkNative(agent)), 'dsh-connect: expert prompt guard');
        this.ctx.effect(() => loop.registerClaimGuard(EXPERT_GUARD_ID, (agent) => this.checkNative(agent)), 'dsh-connect: expert claim guard');
        this.#native = true;
      }
    } catch (error) { this.#initError = error; }
  }

  private state(session: ExpertHostSession): ExpertProjectionFact {
    if (this.#projection) return this.#projection.stateOf(session) as ExpertProjectionFact;
    return foldLog(session.snapshotEvents(), session.inheritedEventCount);
  }

  private roleText(agent: ExpertHostAgent): string {
    if (this.#native) {
      this.checkNative(agent);
      const native = this.preselectState(agent.session);
      if (native.selected) return native.selected.expert ? this.#store!.roleFor(native.selected.expert) : '';
    }
    const selected = this.state(agent.session).view.selected;
    if (!selected?.expert) return '';
    if (!this.#store) throw protocolError('expert_unavailable', 'Expert storage not ready');
    return this.#store.roleFor(selected.expert);
  }

  /** Subagent and side Sessions inherit their creator's Workspace instead of a direct membership row. */
  private async requireWorkspaceForRead(sessionId: string, claimed?: string, signal?: AbortSignal): Promise<string> {
    try {
      return this.requireWorkspace(sessionId, claimed);
    } catch (error) {
      if (!this.ctx.sessionQuery || !isRecord(error) || error.code !== 'workspace_forbidden') throw error;
      const lineage = await this.ctx.sessionQuery.traceSession(sessionId, signal);
      signal?.throwIfAborted();
      const workspace = this.workspaces.list().find((entry) =>
        lineage.ancestors.some((ancestor) => entry.sessionIds.includes(ancestor.header.id)));
      if (!workspace) throw error;
      if (claimed !== undefined && workspace.id !== claimed) {
        throw protocolError('workspace_mismatch', 'Session belongs to another workspace');
      }
      return workspace.id;
    }
  }

  private requireWorkspace(sessionId: string, claimed?: string): string {
    const workspace = this.workspaces.list().find((entry) => entry.sessionIds.includes(sessionId));
    if (!workspace) throw protocolError('workspace_forbidden', 'Session has no current workspace');
    if (claimed !== undefined && workspace.id !== claimed) throw protocolError('workspace_mismatch', 'Session belongs to another workspace');
    return workspace.id;
  }
}

export function legacyExpertSessionSafe(historical: ExpertProjectionFact, native?: PreselectState): boolean {
  // Even an unknown/failed request with no selected/built wire view is a retired Session.
  if (Object.keys(historical.requests).length || historical.view.selected || historical.view.built) return false;
  if (!native) return true;
  return !hasRetiredPreselectHistory(native);
}

function hasRetiredPreselectHistory(native: PreselectState): boolean {
  return native.unknown || native.requiredGuardIds.includes(EXPERT_GUARD_ID) || native.selected !== null
    || Object.keys(native.requests).length > 0 || Object.keys(native.runs).length > 0
    || Object.keys(native.malformedRuns).length > 0;
}

export function sessionProjectionResult(
  sessionId: string, workspaceId: string, projection: SessionProjectionsValue,
): SessionExpertGetResult {
  if (projection === null) throw protocolError('not_found', `Session "${sessionId}" not found`);
  if (projection.kind !== 'sequenced' || !Number.isSafeInteger(projection.asOfSeq)) {
    return { sessionId, workspaceId, status: 'unknown', error: 'expert_selection_unknown' };
  }
  try {
    const view = readWireView(projection.values[EXPERT_PROJECTION]);
    if (view.hasLegacyHistory) return { sessionId, workspaceId, status: 'unknown', error: 'legacy_expert_retired' };
    return sessionResultFromView(sessionId, workspaceId, view);
  } catch { return { sessionId, workspaceId, status: 'unknown', error: 'expert_selection_unknown' }; }
}

export function sessionResultFromView(sessionId: string, workspaceId: string, view: ExpertWireView): SessionExpertGetResult {
  const result: {
    sessionId: string; workspaceId: string; status: 'ready';
    current?: import('../../types.js').SessionExpertRef; pending?: import('../../types.js').SessionExpertRef;
    currentClear?: true; pendingClear?: true;
  } = { sessionId, workspaceId, status: 'ready' };
  if (view.built) {
    if (view.built.expert) result.current = {
      ...view.built.expert, effectiveFromTurn: view.built.effectiveFromTurn, selectionSeq: view.built.selectionSeq,
    };
    else result.currentClear = true;
  }
  const pending = view.selected && (!view.built
    || selectionIdentity(view.selected.expert) !== selectionIdentity(view.built.expert)) ? view.selected : null;
  if (pending) {
    if (pending.expert) result.pending = { ...pending.expert, effectiveFromTurn: 0, selectionSeq: pending.selectionSeq };
    else result.pendingClear = true;
  }
  return result;
}

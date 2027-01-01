import { randomUUID } from 'node:crypto';
import type {
  ApprovalOutcome,
  ApprovalRequest,
  AskUserQuestionAnswer,
  AskUserQuestionItem,
  AskUserQuestionRequest,
  HostContext,
  InteractionAgent,
  WorkspaceRegistry,
} from '../host-api.js';
import type { Logger, TransportEnvelope } from '../types.js';
import { protocolError } from './request-cache.js';
import type { WorkspacePolicy } from './workspace-policy.js';

/** Legacy Servers without a policy TTL retain a bounded fallback window. */
const DEFAULT_GRACE_MS = 60_000;
/** Reserve transit time before the Server's stricter policy TTL can expire. */
const SERVER_TTL_MARGIN_MS = 1_000;
const MAX_QUESTIONS = 8;
const MAX_OPTIONS = 16;
const MAX_LABEL = 512;
const MAX_DETAIL = 4096;

type RelayKind = 'approval' | 'question';

export interface InteractionRespondParams {
  readonly interactionId: string;
  readonly kind: string;
  readonly decision?: string;
  readonly answers?: readonly { readonly id: string; readonly selected: readonly string[]; readonly custom?: string }[];
}

export interface InteractionBridgeOptions {
  readonly ctx: Pick<HostContext, 'on' | 'sessionQuery'>;
  readonly workspaceRegistry: WorkspaceRegistry;
  readonly policy: WorkspacePolicy;
  readonly deviceId: string;
  readonly emit: (event: TransportEnvelope) => void;
  /** Server reports whether any authorized active phone can receive the request. */
  /** Optional policy TTL is authoritative; graceMs is a legacy fallback only. */
  readonly audience?: (workspaceId: string) => Promise<boolean | {
    readonly watching: boolean; readonly ttlMs?: number; readonly fixedApproval?: boolean;
  }>;
  readonly logger?: Logger;
  readonly graceMs?: number;
}

interface PendingRelay {
  readonly interactionId: string;
  readonly kind: RelayKind;
  readonly sessionId: string;
  readonly title: string;
  readonly toolName?: string;
  readonly reason?: string;
  readonly questions: readonly AskUserQuestionItem[];
  readonly createdAt: number;
  readonly expiresAt: number;
  settled: boolean;
  delegated: boolean;
  resolve: (value: unknown) => void;
  reject: (error: unknown) => void;
  timer: NodeJS.Timeout | null;
  detachAbort: (() => void) | null;
  handOff: (() => Promise<void>) | null;
}

function bounded(value: unknown, limit: number): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.replace(/[\r\n]+/g, ' ').trim();
  if (!trimmed) return undefined;
  return trimmed.length > limit ? `${trimmed.slice(0, Math.max(1, limit - 1))}…` : trimmed;
}

function sessionOf(agent: InteractionAgent | undefined): string | undefined {
  const id = agent?.id;
  return typeof id === 'string' && id.length > 0 ? id : undefined;
}

/**
 * Routes one DSH waterfall request to the Server and the local Owner panel.
 * The pending map is the single synchronous decision arbiter: either device
 * settles it once, or the desktop native answerer receives an explicit handoff.
 * A granted phone need not be polling in the foreground on current Servers.
 * Legacy Servers retain their old audience semantics and fallback window.
 */
export class InteractionBridge {
  readonly #ctx: Pick<HostContext, 'on' | 'sessionQuery'>;
  readonly #workspaceRegistry: WorkspaceRegistry;
  readonly #policy: WorkspacePolicy;
  readonly #deviceId: string;
  readonly #emit: (event: TransportEnvelope) => void;
  readonly #audience: ((workspaceId: string) => Promise<boolean | {
    readonly watching: boolean; readonly ttlMs?: number; readonly fixedApproval?: boolean;
  }>) | undefined;
  readonly #logger: Logger;
  readonly #graceMs: number;
  readonly #pending = new Map<string, PendingRelay>();
  readonly #disposers: (() => void)[] = [];
  #attached = false;
  #disposed = false;

  constructor({
    ctx,
    workspaceRegistry,
    policy,
    deviceId,
    emit,
    audience,
    logger = console,
    graceMs,
  }: InteractionBridgeOptions) {
    this.#ctx = ctx;
    this.#workspaceRegistry = workspaceRegistry;
    this.#policy = policy;
    this.#deviceId = deviceId;
    this.#emit = emit;
    this.#audience = audience;
    this.#logger = logger;
    this.#graceMs = typeof graceMs === 'number' && graceMs >= 200 ? graceMs : DEFAULT_GRACE_MS;
  }

  /** Registers both interaction answerers. Safe to call once per runtime. */
  attach(): void {
    if (this.#attached || this.#disposed) return;
    const on = this.#ctx.on;
    if (typeof on !== 'function') {
      this.#logger.warn?.('DSH Connect: Host does not expose interaction events; remote approval stays on the desktop');
      return;
    }
    this.#attached = true;
    try {
      this.#disposers.push(this.#ctx.on!('approval/request', ((request: ApprovalRequest, next: () => Promise<unknown>) =>
        this.#relayApproval(request, next)) as never, { prepend: true }));
      this.#disposers.push(this.#ctx.on!('user-questions/request', ((request: AskUserQuestionRequest, next: () => Promise<unknown>) =>
        this.#relayQuestion(request, next)) as never, { prepend: true }));
    } catch {
      // Cordis 0.4.1 throws FiberError('NOT_LIVE') when the Host fiber is unloading.
      // Remote approval is optional; never break plugin teardown or startup for it.
      for (const dispose of this.#disposers.splice(0)) {
        try { dispose(); } catch { /* already unloading */ }
      }
      this.#attached = false;
      this.#logger.info?.('DSH Connect: interaction listeners unavailable; remote approval stays on the desktop');
    }
  }

  /** Server-authenticated phone response; local Owner uses decideOnDesktop. */
  respond(params: InteractionRespondParams): { readonly accepted: true; readonly interactionId: string } {
    return this.#respond(params, 'remote');
  }

  /** Explicit Owner answer on the same pending request, without a second DSH prompt. */
  decideOnDesktop(params: InteractionRespondParams): { readonly accepted: true; readonly interactionId: string } {
    return this.#respond(params, 'desktop');
  }

  #respond(params: InteractionRespondParams, source: 'remote' | 'desktop'): { readonly accepted: true; readonly interactionId: string } {
    const pending = this.#pending.get(params.interactionId);
    if (!pending || pending.settled || pending.delegated) {
      throw protocolError('interaction_not_found', 'The interaction is no longer pending on the desktop');
    }
    if (Date.now() >= pending.expiresAt) {
      throw protocolError('interaction_expired', 'The phone answer window has closed');
    }
    if (params.kind !== pending.kind) {
      throw protocolError('interaction_invalid', 'The decision does not match the pending interaction');
    }
    if (pending.kind === 'approval') {
      if (params.decision !== 'allow-once' && params.decision !== 'reject') {
        throw protocolError('interaction_invalid', 'Approval decisions must be allow-once or reject');
      }
      this.#settle(pending, source, params.decision === 'allow-once' ? 'allowed-once' : 'rejected');
    } else {
      const answer = this.#answerOf(pending, params.answers);
      this.#settle(pending, source, answer);
    }
    return { accepted: true, interactionId: params.interactionId };
  }

  /** Bounded request details for the local Owner panel (never forwarded to another peer). */
  pendingForDesktop(): readonly {
    interactionId: string; kind: RelayKind; sessionId: string; title: string; toolName?: string;
    reason?: string; questions?: readonly AskUserQuestionItem[]; expiresAt: string;
  }[] {
    return [...this.#pending.values()].filter((item) => !item.settled && !item.delegated && Date.now() < item.expiresAt)
      .map((item) => ({
        interactionId: item.interactionId, kind: item.kind, sessionId: item.sessionId,
        title: item.title, ...(item.toolName ? { toolName: item.toolName } : {}),
        ...(item.reason ? { reason: item.reason } : {}),
        ...(item.kind === 'question' ? { questions: item.questions } : {}),
        expiresAt: new Date(item.expiresAt).toISOString(),
      }));
  }

  /** Owner-requested handoff shares the timer's withdraw-before-next path. */
  takeover(interactionId: string): boolean {
    const pending = this.#pending.get(interactionId);
    if (!pending || pending.settled || pending.delegated || Date.now() >= pending.expiresAt || !pending.handOff) return false;
    void pending.handOff();
    return true;
  }

  /** Offline phone delivery can no longer succeed; restore the desktop immediately. */
  handoffAllToDesktop(): void {
    for (const pending of [...this.#pending.values()]) {
      if (!pending.settled && !pending.delegated) void pending.handOff?.();
    }
  }

  dispose(): void {
    if (this.#disposed) return;
    this.#disposed = true;
    for (const dispose of this.#disposers.splice(0)) {
      try {
        dispose();
      } catch {
        // Host disposal must not throw into plugin teardown.
      }
    }
    for (const pending of [...this.#pending.values()]) {
      if (pending.settled || pending.delegated) continue;
      if (pending.handOff) {
        void pending.handOff();
      } else {
        this.#settle(pending, 'cancelled', undefined, undefined);
      }
    }
  }

  async #relayApproval(request: ApprovalRequest, next: () => Promise<unknown>): Promise<ApprovalOutcome> {
    const toolName = bounded(request.toolName, MAX_LABEL);
    const target = await this.#relayTarget('approval', sessionOf(request.agent), toolName, request.signal);
    if (!target) {
      if (request.signal?.aborted) return 'cancelled';
      return next() as Promise<ApprovalOutcome>;
    }
    return this.#relay(
      'approval',
      {
        sessionId: target.sessionId,
        workspaceId: target.workspaceId,
        title: toolName ?? '工具审批',
        toolName,
        // Protocol v1 carries one bounded string; DSH 0.2.2 requires `en` in
        // its localized presentation object, so use it without leaking the
        // Host DTO into the wire protocol.
        reason: bounded(request.displayReason?.en ?? request.reason, MAX_DETAIL),
        callId: bounded(request.callId, 256),
      },
      next,
      request.signal,
    ) as Promise<ApprovalOutcome>;
  }

  async #relayQuestion(request: AskUserQuestionRequest, next: () => Promise<unknown>): Promise<AskUserQuestionAnswer> {
    const target = await this.#relayTarget('question', sessionOf(request.agent), undefined, request.signal);
    if (!target) {
      if (request.signal?.aborted) {
        throw protocolError('interaction_cancelled', 'The request was withdrawn before the user answered');
      }
      return next() as Promise<AskUserQuestionAnswer>;
    }
    const questions = this.#questionsOf(request.questions);
    // DSH 0.4.1 adds a timed `timeout: { id }` variant (exclusive with `wait`). The
    // phone protocol has no deadline semantics for it, so fail closed to the desktop.
    if (request.timeout !== undefined || (request.wait !== undefined && typeof request.wait.callId !== 'string')) {
      this.#skip('question', 'unsupported-question-shape', {
        sessionId: target.sessionId,
        workspaceId: target.workspaceId,
      });
      return next() as Promise<AskUserQuestionAnswer>;
    }
    if (!questions || questions.length === 0) {
      if (Array.isArray(request.questions) && request.questions.length > 0) {
        this.#skip('question', 'unsafe-question-shape', {
          sessionId: target.sessionId,
          workspaceId: target.workspaceId,
        });
      }
      return next() as Promise<AskUserQuestionAnswer>;
    }
    if (questions.some((question) => question.intent?.kind === 'approval') && request.wait !== undefined) {
      this.#skip('question', 'unsafe-question-shape', {
        sessionId: target.sessionId,
        workspaceId: target.workspaceId,
      });
      return next() as Promise<AskUserQuestionAnswer>;
    }
    return this.#relay(
      'question',
      {
        sessionId: target.sessionId,
        workspaceId: target.workspaceId,
        title: bounded(questions[0]?.header, MAX_LABEL) ?? '需要你的回答',
        callId: bounded(request.wait?.callId, 256),
        questions,
      },
      next,
      request.signal,
    ) as Promise<AskUserQuestionAnswer>;
  }

  async #relay(
    kind: RelayKind,
    view: {
      sessionId: string;
      workspaceId: string;
      title: string;
      toolName?: string;
      reason?: string;
      callId?: string;
      questions?: readonly AskUserQuestionItem[];
    },
    next: () => Promise<unknown>,
    signal: AbortSignal | undefined,
  ): Promise<unknown> {
    if (signal?.aborted) {
      if (kind === 'approval') return 'cancelled';
      throw protocolError('interaction_cancelled', 'The request was withdrawn before the user answered');
    }
    const audience = await this.#watching(view.workspaceId);
    if (!audience.watching) {
      this.#skip(kind, 'no-authorized-phone', {
        sessionId: view.sessionId,
        workspaceId: view.workspaceId,
        toolName: view.toolName,
      });
      return next();
    }
    if (view.questions?.some((question) => question.intent?.kind === 'approval')
      && audience.fixedApproval !== true) {
      this.#skip(kind, 'unsupported-fixed-approval-server', {
        sessionId: view.sessionId,
        workspaceId: view.workspaceId,
        toolName: view.toolName,
      });
      return next();
    }

    const interactionId = `int_${randomUUID()}`;
    // Current Server policy TTL determines the pending window (less transit
    // margin). A legacy Server without TTL retains the old bounded grace.
    const graceMs = audience.ttlMs === undefined
      ? (audience.legacy ? Math.min(this.#graceMs, 6_000) : this.#graceMs)
      : Math.max(200, audience.ttlMs - SERVER_TTL_MARGIN_MS);
    const pending = this.#open(kind, interactionId, view.sessionId, view.title, view.toolName,
      view.reason, view.questions ?? [], graceMs);
    pending.handOff = () => this.#handOff(pending, next);
    const settled = new Promise<unknown>((resolve, reject) => {
      pending.resolve = resolve;
      pending.reject = reject;
    });
    const questions = view.questions?.map((question) => ({
      id: question.id,
      question: question.question,
      ...(question.detail ? { detail: question.detail } : {}),
      ...(question.header !== undefined ? { header: question.header } : {}),
      ...(question.options?.length ? { options: question.options } : {}),
      ...(question.multiSelect === true ? { multiSelect: true } : {}),
      ...(question.intent?.kind === 'approval' ? {
        approval: {
          approve: question.intent.approve,
          reject: question.intent.reject,
          ...(question.intent.remember ? { remember: {
            approve: question.intent.remember.approve,
            reject: question.intent.remember.reject,
          } } : {}),
        },
      } : {}),
    }));
    const requestEvent: TransportEnvelope = {
      v: 1,
      type: 'event',
      eventId: `evt_${randomUUID()}`,
      deviceId: this.#deviceId,
      sessionId: view.sessionId,
      kind: 'interaction.request',
      occurredAt: new Date().toISOString(),
      data: {
        interactionId,
        kind,
        sessionId: view.sessionId,
        workspaceId: view.workspaceId,
        workspaceName: this.#workspaceName(view.workspaceId),
        title: view.title,
        ...(view.toolName ? { toolName: view.toolName } : {}),
        ...(view.reason ? { reason: view.reason } : {}),
        ...(view.callId ? { callId: view.callId } : {}),
        ...(questions ? { questions } : {}),
        createdAt: new Date(pending.createdAt).toISOString(),
        expiresAt: new Date(pending.expiresAt).toISOString(),
      },
    };
    try {
      this.#emit(requestEvent);
    } catch (error) {
      // The desktop chain must never depend on a reachable Server.
      this.#settle(pending, 'local', undefined, undefined);
      this.#logger.warn?.('DSH Connect: interaction was not forwarded to the Server', error);
      return next();
    }

    if (signal !== undefined) {
      if (signal.aborted) {
        this.#settle(pending, 'cancelled', undefined, undefined);
        return settled;
      }
      const onAbort = (): void => this.#settle(pending, 'cancelled', undefined, undefined);
      signal.addEventListener('abort', onAbort, { once: true });
      pending.detachAbort = () => signal.removeEventListener('abort', onAbort);
    }

    // The phone owns the prompt for the grace window. If it does not answer,
    // the desktop takes over and the phone copy is withdrawn first.
    pending.timer = setTimeout(() => {
      void pending.handOff?.();
    }, Math.max(0, pending.expiresAt - Date.now()));
    pending.timer.unref();
    return settled;
  }

  #open(
    kind: RelayKind,
    interactionId: string,
    sessionId: string,
    title: string,
    toolName: string | undefined,
    reason: string | undefined,
    questions: readonly AskUserQuestionItem[],
    graceMs: number,
  ): PendingRelay {
    const now = Date.now();
    const pending: PendingRelay = {
      interactionId,
      kind,
      sessionId,
      title,
      ...(toolName ? { toolName } : {}),
      ...(reason ? { reason } : {}),
      createdAt: now,
      expiresAt: now + graceMs,
      questions,
      settled: false,
      delegated: false,
      resolve: () => undefined,
      reject: () => undefined,
      timer: null,
      detachAbort: null,
      handOff: null,
    };
    this.#pending.set(interactionId, pending);
    return pending;
  }

  /** Hand the prompt back to the desktop once the phone's window closes. */
  async #handOff(pending: PendingRelay, next: () => Promise<unknown>): Promise<void> {
    if (pending.settled || pending.delegated) return;
    pending.delegated = true;
    if (pending.timer) clearTimeout(pending.timer);
    pending.timer = null;
    pending.detachAbort?.();
    pending.detachAbort = null;
    this.#pending.delete(pending.interactionId);
    // Withdraw the phone copy before the desktop prompt appears, so the two
    // clients can never both show the same request.
    this.#emitResolution(pending, 'desktop');
    try {
      const value = await Promise.resolve().then(() => next());
      this.#complete(pending, value);
    } catch (error) {
      this.#complete(pending, undefined, error);
    }
  }

  #settle(
    pending: PendingRelay,
    source: 'remote' | 'desktop' | 'cancelled' | 'local',
    value: unknown,
    error?: unknown,
  ): void {
    if (pending.settled) return;
    if (pending.timer) clearTimeout(pending.timer);
    pending.timer = null;
    pending.detachAbort?.();
    pending.detachAbort = null;
    this.#pending.delete(pending.interactionId);
    if (source !== 'local') this.#emitResolution(pending, source === 'remote' ? 'remote' : source);
    if (source === 'cancelled') {
      if (pending.kind === 'approval') this.#complete(pending, 'cancelled');
      else this.#complete(pending, undefined, protocolError('interaction_cancelled', 'The request was withdrawn before the user answered'));
      return;
    }
    this.#complete(pending, value, error);
  }

  #complete(pending: PendingRelay, value: unknown, error?: unknown): void {
    if (pending.settled) return;
    pending.settled = true;
    if (error !== undefined) {
      pending.reject(error);
      return;
    }
    pending.resolve(value);
  }

  #emitResolution(pending: PendingRelay, resolution: string): void {
    try {
      this.#emit({
        v: 1,
        type: 'event',
        eventId: `evt_${randomUUID()}`,
        deviceId: this.#deviceId,
        sessionId: pending.sessionId,
        kind: 'interaction.resolved',
        occurredAt: new Date().toISOString(),
        data: { interactionId: pending.interactionId, resolution },
      });
    } catch (error) {
      this.#logger.warn?.('DSH Connect: interaction resolution was not forwarded to the Server', error);
    }
  }

  async #watching(workspaceId: string): Promise<{
    watching: boolean; ttlMs?: number; legacy?: boolean; fixedApproval?: boolean;
  }> {
    if (!this.#audience) return { watching: false };
    try {
      const response = await this.#audience(workspaceId);
      if (typeof response === 'boolean') return { watching: response };
      if (response.ttlMs === undefined) {
        return { watching: response.watching, legacy: true, fixedApproval: response.fixedApproval === true };
      }
      if (!Number.isSafeInteger(response.ttlMs) || response.ttlMs < 1_200 || response.ttlMs > 86_400_000) {
        return { watching: false };
      }
      return {
        watching: response.watching, ttlMs: response.ttlMs, fixedApproval: response.fixedApproval === true,
      };
    } catch (error) {
      this.#logger.warn?.('DSH Connect: interaction audience query failed', error);
      return { watching: false };
    }
  }

  /**
   * Resolve which granted workspace owns a DSH interaction request.
   *
   * Every reason the phone cannot own the prompt is reported here: the desktop
   * keeps its native prompt in all of them, so a silent skip is
   * indistinguishable from "remote approvals are broken". Operators get one
   * `info` line per declined request naming the exact gate.
   */
  async #relayTarget(
    kind: RelayKind,
    sessionId: string | undefined,
    toolName: string | undefined,
    signal: AbortSignal | undefined,
  ): Promise<{ readonly sessionId: string; readonly workspaceId: string } | undefined> {
    if (!sessionId) {
      this.#skip(kind, 'missing-session', { toolName });
      return undefined;
    }
    const directWorkspaceId = this.#directWorkspaceOf(sessionId);
    if (!this.#policy.hasScope('approve')) {
      this.#skip(kind, 'desktop-scope-missing', {
        sessionId, ...(directWorkspaceId ? { workspaceId: directWorkspaceId } : {}), toolName,
      });
      return undefined;
    }
    const workspaceId = directWorkspaceId ?? await this.#workspaceOf(sessionId, signal);
    if (!workspaceId) {
      this.#skip(kind, 'session-not-in-workspace', { sessionId, toolName });
      return undefined;
    }
    if (!this.#policy.allowsWorkspace(workspaceId)) {
      this.#skip(kind, 'desktop-workspace-not-granted', { sessionId, workspaceId, toolName });
      return undefined;
    }
    return { sessionId, workspaceId };
  }

  #skip(
    kind: RelayKind,
    reason: string,
    detail: { sessionId?: string; workspaceId?: string; toolName?: string },
  ): void {
    const fields = [
      `kind=${kind}`,
      `reason=${reason}`,
      detail.sessionId ? `session=${detail.sessionId}` : '',
      detail.workspaceId ? `workspace=${detail.workspaceId}` : '',
      detail.toolName ? `tool=${bounded(detail.toolName, 120) ?? ''}` : '',
    ].filter(Boolean);
    this.#logger.info?.(`DSH Connect: interaction kept on the desktop (${fields.join(' ')})`);
  }

  #directWorkspaceOf(sessionId: string): string | undefined {
    for (const workspace of this.#workspaceRegistry.list()) {
      if (workspace.sessionIds.includes(sessionId)) return workspace.id;
    }
    return undefined;
  }

  async #workspaceOf(sessionId: string, signal: AbortSignal | undefined): Promise<string | undefined> {
    const query = this.#ctx.sessionQuery;
    if (!query) return undefined;
    try {
      const lineage = await query.traceSession(sessionId, signal);
      if (!lineage.complete || !lineage.root) return undefined;
      // Match DSH's own forkWorkspace rule: the nearest accounted ancestor
      // owns the request. Root-only matching can skip an explicit parent move.
      for (const ancestor of lineage.ancestors) {
        const workspaceId = this.#directWorkspaceOf(ancestor.header.id);
        if (workspaceId) return workspaceId;
      }
      return this.#directWorkspaceOf(lineage.root.header.id);
    } catch {
      // Missing, partial or cyclic lineage never proves a granted workspace.
    }
    return undefined;
  }

  #workspaceName(workspaceId: string): string | undefined {
    for (const workspace of this.#workspaceRegistry.list()) {
      if (workspace.id === workspaceId) return bounded(workspace.title, MAX_LABEL);
    }
    return undefined;
  }

  /**
   * Strict precheck before relay: every string placed on the wire is verbatim.
   * Anything that cannot be expressed losslessly and safely for the phone
   * protocol returns undefined so the whole batch stays on the desktop.
   */
  #questionsOf(questions: readonly AskUserQuestionItem[]): AskUserQuestionItem[] | undefined {
    if (!Array.isArray(questions) || questions.length === 0 || questions.length > MAX_QUESTIONS) {
      return undefined;
    }
    const result: AskUserQuestionItem[] = [];
    const seenIds = new Set<string>();
    for (const item of questions) {
      if (typeof item !== 'object' || item === null || Array.isArray(item)) return undefined;
      // ids and option labels are echoed back to DSH in answers, so newlines,
      // padding, or truncation must never alter them.
      if (typeof item.id !== 'string' || bounded(item.id, 256) !== item.id || seenIds.has(item.id)) return undefined;
      seenIds.add(item.id);
      if (bounded(item.question, MAX_DETAIL) === undefined || item.question.length > MAX_DETAIL) {
        return undefined;
      }
      if (item.detail !== undefined && (typeof item.detail !== 'string' || item.detail.length > MAX_DETAIL)) {
        return undefined;
      }
      if (item.header !== undefined
        && (bounded(item.header, MAX_LABEL) !== item.header || item.header.includes('\0'))) {
        return undefined;
      }
      const rawOptions = item.options ?? [];
      if (!Array.isArray(rawOptions) || rawOptions.length > MAX_OPTIONS) return undefined;
      const options: { label: string; description?: string }[] = [];
      const seenLabels = new Set<string>();
      for (const option of rawOptions) {
        if (typeof option !== 'object' || option === null || Array.isArray(option)) return undefined;
        if (typeof option.label !== 'string' || bounded(option.label, MAX_LABEL) !== option.label
          || seenLabels.has(option.label)) {
          return undefined;
        }
        seenLabels.add(option.label);
        if (option.description !== undefined
          && (typeof option.description !== 'string' || option.description.length > MAX_DETAIL)) {
          return undefined;
        }
        options.push({
          label: option.label,
          ...(option.description ? { description: option.description } : {}),
        });
      }

      const intent = item.intent;
      if (intent !== undefined) {
        if (typeof intent !== 'object' || intent === null || !item.detail || item.detail.trim() === '') return undefined;
        if (intent.kind === 'plan-review') {
          if (item.multiSelect === true || !options.some((option) => option.label === intent.approve)) {
            return undefined;
          }
        } else if (intent.kind === 'approval') {
          // Mirror DSH's fixed-approval contract. The intent stays in the
          // Owner-local pending view; only the minimal action labels cross the
          // wire as `approval`, never subject/display/icon Host metadata.
          if (questions.length !== 1 || item.multiSelect === true) return undefined;
          if (intent.remember !== undefined
            && (typeof intent.remember !== 'object' || intent.remember === null)) return undefined;
          const labels = [intent.approve, intent.reject];
          if (intent.remember) labels.push(intent.remember.approve, intent.remember.reject);
          if (labels.some((label) => typeof label !== 'string' || label.includes('\0')
            || bounded(label, MAX_LABEL) !== label)
            || new Set(labels).size !== labels.length
            || options.length !== labels.length
            || labels.some((label) => !options.some((option) => option.label === label))) {
            return undefined;
          }
        } else {
          return undefined;
        }
      }

      result.push({
        id: item.id,
        question: item.question,
        ...(item.detail ? { detail: item.detail } : {}),
        ...(item.header !== undefined ? { header: item.header } : {}),
        ...(options.length > 0 ? { options } : {}),
        ...(item.multiSelect === true ? { multiSelect: true } : {}),
        ...(intent?.kind === 'approval' ? { intent } : {}),
      });
    }
    return result;
  }

  #answerOf(
    pending: PendingRelay,
    answers: InteractionRespondParams['answers'],
  ): AskUserQuestionAnswer {
    if (!Array.isArray(answers) || answers.length !== pending.questions.length) {
      throw protocolError('interaction_invalid', 'One answer is required for every question');
    }
    const byId = new Map(pending.questions.map((question) => [question.id, question]));
    const seen = new Set<string>();
    const result = answers.map((answer: { readonly id: string; readonly selected: readonly string[]; readonly custom?: string }) => {
      if (typeof answer !== 'object' || answer === null || Array.isArray(answer)
        || Object.keys(answer).some((key) => !['id', 'selected', 'custom'].includes(key))
        || typeof answer.id !== 'string' || !Array.isArray(answer.selected)
        || !answer.selected.every((label) => typeof label === 'string')
        || (answer.custom !== undefined && typeof answer.custom !== 'string')) {
        throw protocolError('interaction_invalid', 'Each answer must contain an id, a string selected array and optional string custom');
      }
      const question = byId.get(answer.id);
      if (!question) throw protocolError('interaction_invalid', 'Answer does not match a pending question');
      if (seen.has(answer.id)) throw protocolError('interaction_invalid', 'Each question may be answered once');
      seen.add(answer.id);
      if (question.intent?.kind === 'approval'
        && (answer.custom !== undefined || answer.selected.length !== 1)) {
        throw protocolError('interaction_invalid', 'Fixed approvals require exactly one option and no custom answer');
      }
      const labels = new Set((question.options ?? []).map((option) => option.label));
      const selected = [...new Set(answer.selected)];
      if (selected.length > 16) throw protocolError('interaction_invalid', 'Too many selected options');
      if (!question.multiSelect && selected.length > 1) {
        throw protocolError('interaction_invalid', 'The question accepts a single option');
      }
      for (const label of selected) {
        if (!labels.has(label)) throw protocolError('interaction_invalid', 'Selected option is not offered by the question');
      }
      const custom = bounded(answer.custom, MAX_DETAIL);
      // DSH semantics: a typed answer overrides a single-select choice and
      // supplements the labels of a multi-select question.
      const finalSelected = custom && !question.multiSelect ? [] : selected;
      return { id: answer.id, selected: [...finalSelected], ...(custom ? { custom } : {}) };
    });
    return { answers: result };
  }
}

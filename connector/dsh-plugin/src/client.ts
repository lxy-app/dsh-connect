import type * as ReactTypes from 'react';
import type {
  ConnectorScope,
  ConnectorStatus,
  ExpertRefV1,
  SessionExpertGetResult,
  PublicChallenge,
  WorkspaceGrant,
  WorkspaceInfo,
} from './types.js';

type ReactApi = typeof ReactTypes;
type Translate = (key: string) => string;
type Disposable = () => void;

interface PendingDesktopInteraction {
  readonly interactionId: string;
  readonly kind: 'approval' | 'question';
  readonly sessionId: string;
  readonly title: string;
  readonly toolName?: string;
  readonly reason?: string;
  readonly questions?: readonly {
    readonly id: string; readonly question: string; readonly detail?: string; readonly header?: string;
    readonly multiSelect?: boolean; readonly options?: readonly { readonly label: string; readonly description?: string }[];
  }[];
  readonly expiresAt: string;
}

interface LocalAssetInventory {
  readonly workspaceId: string;
  readonly items: readonly { readonly kind: 'skill' | 'mcp'; readonly name: string;
    readonly source: string; readonly scope: string; readonly state: string; readonly detail?: string }[];
  readonly discovery: { readonly skills: string; readonly mcp: string };
  readonly truncated: boolean;
}
interface CreationModelChoice {
  readonly provider: string;
  readonly model: string;
  readonly reasoningEffort?: string;
}
interface CreationModelOption extends CreationModelChoice {
  readonly providerName: string;
  readonly modelName: string;
  readonly available: boolean;
}
interface CreationModelCatalog {
  readonly default: CreationModelChoice;
  readonly options: readonly CreationModelOption[];
  readonly unavailableProviders: readonly { readonly id: string; readonly name: string }[];
}
interface ExpertCreationError {
  readonly message: string;
  readonly code?: string;
  readonly detail?: string;
}
interface RpcSuccess<T = unknown> {
  readonly ok: true;
  readonly value: T;
}

interface RpcFailure {
  readonly ok: false;
  readonly error: { readonly code: string; readonly message: string };
}

interface CandidateClaim {
  readonly name: string; readonly token: string; readonly hint?: string; readonly attachments?: boolean;
  submit(args: string, scope: unknown, attachments: readonly unknown[]): Promise<{ kind: 'success' | 'error'; text?: string }>;
}
interface CandidateSource {
  readonly name: string; readonly trigger: '/'; readonly order: number;
  candidates(session: { sessionId: string }, request: { query: string }): Promise<readonly { name: string; label: string }[]>;
  onPick(pick: { candidate: { name: string }; session: { sessionId: string } }): { claim: CandidateClaim };
  matchSpace(session: { sessionId: string }, token: string): { claim: CandidateClaim } | undefined;
  matchEnter(session: { sessionId: string }, line: string, signal: AbortSignal,
    envelope: { attachments: number }): Promise<{ claim: CandidateClaim } | undefined>;
  matchClaim(session: { sessionId: string }, token: string, signal: AbortSignal): Promise<CandidateClaim | undefined>;
}
interface CandidateOccurrence {
  readonly source?: string;
  readonly ref?: string;
  readonly offset?: number;
  readonly length?: number;
}
interface CandidateInput {
  readonly draft: string; readonly draftRev: number; readonly phase: string;
  readonly claim?: { readonly token: string };
  readonly attachmentIds: readonly string[]; readonly occurrences: readonly CandidateOccurrence[];
}
interface ExpertReferenceInsert {
  readonly source: string;
  readonly ref: string;
  readonly label: string;
  readonly appearance?: 'file' | 'folder' | 'session';
  readonly clipboardText: string;
}
interface ExpertReferenceSource {
  readonly name: string;
  readonly trigger: '@';
  candidates(session: { sessionId: string }, request: { query: string }): Promise<readonly []>;
  onPick(): undefined;
  readonly codec: { clipboardText(ref: string): string; serialize(ref: string, signal: AbortSignal): Promise<string> };
}
interface NewExpertInputActions {
  captureInsertion(): { start: number; end: number; draftRev: number };
  persistDraft(): void;
}
interface CandidateDraftSnapshot {
  readonly text: string; readonly references: readonly unknown[];
  readonly quotes?: readonly unknown[]; readonly command?: { readonly token: string };
}
interface ClientContext {
  get?(name: string): unknown;
  readonly conversation: { readonly input: { for(scope: unknown): { state: { getSnapshot(): CandidateInput };
    focus(): void; readonly draftSnapshot?: CandidateDraftSnapshot;
    /** Host-owned composer toast (SessionInput.notify); every supported Host exposes it. */
    notify?(level: 'info' | 'error', text: string): void } } };
  readonly inputTriggers: { registerSource(source: CandidateSource | ExpertReferenceSource): Disposable };
  readonly sessions: { scope(sessionId: string): { bail(scope: unknown, event: string, request: unknown): boolean | undefined } | undefined;
    sessionOf(scope: unknown): { sessionId: string } | undefined };
  readonly connection: {
    readonly rpc: {
      call(channel: string, endpoint: string, payload: unknown, signal: AbortSignal): Promise<RpcSuccess | RpcFailure>;
    };
  };
  readonly locale: {
    register(namespace: string, locale: string, dictionary: Record<string, string>): Disposable;
    bind(namespace: string): Translate;
    subscribe(listener: () => void): Disposable;
  };
  readonly slots: {
    inject(key: string, callback: () => Disposable): void;
    register<Props extends object>(options: Readonly<Record<string, unknown>>, component: ReactTypes.ComponentType<Props>): Disposable;
  };
  effect(register: () => void | Disposable): void;
}

interface ClientModule {
  readonly inject: readonly string[];
  apply(ctx: ClientContext): void;
}

interface ModuleDefinition {
  readonly id: string;
  factory(require: (id: string) => unknown): ClientModule;
}

interface GeneratedExpertUserTextNode {
  readonly data: { readonly name: string; readonly revision: string };
}

interface GeneratedExpertUserTextRule {
  readonly id: 'dshConnectExpert';
  readonly order: 10;
  match(text: string, from: number): {
    readonly id: 'dshConnectExpert'; readonly start: number; readonly end: number;
    readonly data: { readonly name: string; readonly revision: string };
  } | undefined;
}

interface UiConversationCapability {
  readonly userText?: {
    register(rule: GeneratedExpertUserTextRule): Disposable;
  };
}

type ColorScheme = 'light' | 'dark';
interface ThemeSnapshot {
  readonly active: { readonly colorScheme: ColorScheme };
}
type UseTheme = <T>(selector: (snapshot: ThemeSnapshot) => T) => T;

type GeneratedExpertPresentationState =
  | { readonly status: 'loading' | 'unavailable' }
  | { readonly status: 'ready' | 'updated'; readonly displayName: string };

type ExpertAvatarGender = 'male' | 'female' | 'unspecified';
type ExpertAvatarDraft =
  | { readonly source: 'default'; readonly revision: string }
  | { readonly source: 'builtin'; readonly assetId: string; readonly revision: string };
interface BuiltinExpertAvatarItem {
  readonly assetId: string;
  readonly theme: string;
  readonly genderPresentation: ExpertAvatarGender;
  readonly revision: string;
  readonly dataUrl: string;
}
interface BuiltinExpertAvatarCatalog {
  readonly catalogRevision: string;
  readonly items: readonly BuiltinExpertAvatarItem[];
  readonly unavailable: readonly string[];
}
interface DefaultExpertAvatarPreview {
  readonly revision: string;
  readonly text: string;
  readonly backgroundColor: string;
  readonly foregroundColor: string;
}
type ExpertAvatarReadView =
  | { readonly status: 'default' | 'fallback'; readonly avatar: DefaultExpertAvatarPreview & { readonly source: 'default' } }
  | { readonly status: 'ready'; readonly avatar: { readonly source: 'builtin' | 'ai' | 'upload'; readonly assetId: string;
    readonly revision: string; readonly dataUrl: string } };
interface ExpertCreationDetail {
  readonly pluginJson: string;
  readonly agentMd: string;
  readonly revision: string;
  readonly avatar: ExpertAvatarReadView;
  readonly defaultAvatar: DefaultExpertAvatarPreview;
}

declare global {
  interface Window {
    __ModuleLoader__: {
      load(definition: ModuleDefinition): void;
    };
  }
}

window.__ModuleLoader__.load({
  id: '@lxyapp/dsh-connect',
  factory(require) {
    const React = require('react') as ReactApi;
    const h = React.createElement;
    const { useCallback, useEffect, useRef, useState } = React;
    const NS = 'dsh-connect';
    const PANEL = 'dsh-connect';
    const CREATION_PENDING_KEY = 'dsh-connect:expert-creation:pending';
    const creationResume = (() => {
      try {
        const value: unknown = JSON.parse(localStorage.getItem(CREATION_PENDING_KEY) ?? 'null');
        if (value && typeof value === 'object' && 'jobId' in value && 'requestId' in value
          && typeof value.jobId === 'string' && typeof value.requestId === 'string'
          && /^expert-generation-expertcreate_[0-9a-f-]{36}$/.test(value.jobId)
          && /^expertcreate_[0-9a-f-]{36}$/.test(value.requestId)) {
          return { jobId: value.jobId, requestId: value.requestId };
        }
      } catch { /* Storage is optional; the Host Session still prevents silent duplicate generation. */ }
      return { jobId: '', requestId: '' };
    })();
    const creationDraft: { description: string; pluginJson: string; agentMd: string;
      editing: { name: string; revision: string; avatarRevision: string | null } | null;
      avatarDraft: ExpertAvatarDraft | null; defaultPreview: DefaultExpertAvatarPreview | null;
      avatarPreviewUrl: string; avatarDirty: boolean } = {
      description: '', pluginJson: '', agentMd: '', editing: null,
      avatarDraft: null, defaultPreview: null, avatarPreviewUrl: '', avatarDirty: false,
    };
    const persistCreationResume = (): void => {
      try {
        if (creationResume.jobId) localStorage.setItem(CREATION_PENDING_KEY, JSON.stringify(creationResume));
        else localStorage.removeItem(CREATION_PENDING_KEY);
      } catch { /* Retain the in-memory request identity while this Client module lives. */ }
    };
    // Single source for action order and labels; the pairing screen and the
    // post-pairing grant editor must offer exactly the same vocabulary.
    const SCOPE_OPTIONS: ReadonlyArray<readonly [ConnectorScope, string]> = [
      ['read', 'read'], ['prompt', 'prompt'], ['approve', 'approve'], ['cancel', 'cancelRun'], ['speech', 'speech'],
    ];
    const scopeLabel = (t: Translate, scope: ConnectorScope): string => t(scope === 'cancel' ? 'cancelRun' : scope);
    const creationModelKey = (choice: CreationModelChoice): string => JSON.stringify([choice.provider, choice.model]);
    const CREATION_ERROR_CODES = ['invalid_request', 'invalid_draft', 'invalid_response', 'model_unavailable', 'payload_too_large', 'timeout',
      'cancelled', 'outcome_unknown', 'request_in_flight', 'idempotency_conflict', 'method_not_supported', 'not_found', 'generation_failed'];
    const creationErrorCode = (reason: unknown): string => typeof reason === 'object' && reason !== null
      && 'code' in reason && typeof reason.code === 'string' && CREATION_ERROR_CODES.includes(reason.code) ? reason.code : 'generation_failed';
    const creationFailureMessage = (t: Translate, code: string): string => {
      const key = CREATION_ERROR_CODES.includes(code) ? `creationError_${code}` : 'creationError_generation_failed';
      return `${t('creationRetry')}\n${t(key)}`;
    };
    const creationUnknownMessage = (t: Translate): string => `${t('creationStatusPending')}\n${t('creationError_outcome_unknown')}`;

    // Private alias, scoped to this Client source; never register it in the Host command catalog.
    const SOURCE = 'dsh-connect-private-expert';
    const GENERATED_EXPERT_SOURCE = 'dsh-connect-generated-expert-ref';
    const GENERATED_EXPERT_SENTINEL = '/dshc-expert-invalid';
    const generatedExpertRef = (name: string, revision: string): string => `${name}@${revision}`;
    const generatedExpertUserTextRule: GeneratedExpertUserTextRule = {
      id: 'dshConnectExpert', order: 10,
      match(text, from) {
        if (from !== 0) return undefined;
        const match = /^\/dshc-expert-([a-z][a-z0-9]*(?:-[a-z0-9]+)*)-([a-f0-9]{12})(?=\s|$)/.exec(text);
        if (!match || match[1]!.length > 64) return undefined;
        return {
          id: 'dshConnectExpert', start: 0, end: match[0].length,
          data: { name: match[1]!, revision: match[2]! },
        };
      },
    };
    function generatedExpertReferenceSource(ctx: ClientContext, t: Translate): ExpertReferenceSource {
      return { name: GENERATED_EXPERT_SOURCE, trigger: '@',
        async candidates() { return []; }, onPick() { return undefined; },
        codec: {
          clipboardText() { return GENERATED_EXPERT_SENTINEL; },
          async serialize(ref, signal) {
            if (signal.aborted) throw new Error(t('newExpertSendAborted'));
            const match = /^([a-z][a-z0-9]*(?:-[a-z0-9]+)*)@([a-f0-9]{64})$/.exec(ref);
            if (!match || match[1]!.length > 64) throw new Error(t('newExpertSendInvalid'));
            const name = match[1]!; const revision = match[2]!;
            // Pre-send gate: the exact revision must still exist and this Host must be able to run it.
            // Every failure keeps the draft and its attachments; nothing is sent as the ordinary assistant.
            try { await call(ctx, 'expert.invocation.check', { name, revision }); }
            catch (reason) {
              const code = typeof reason === 'object' && reason !== null && 'code' in reason ? String(reason.code) : '';
              throw new Error(code === 'expert_changed' ? t('newExpertSendChanged') : t('newExpertSendUnavailable'));
            }
            if (signal.aborted) throw new Error(t('newExpertSendAborted'));
            // Keep a whitespace boundary even if the editable space after the chip was deleted.
            // DSH recognizes user-invocable Skills only as whitespace-bounded `/name` tokens.
            return `/dshc-expert-${name}-${revision.slice(0, 12)} `;
          },
        },
      };
    }
    type FrozenPrompt = { requestId: string; ref: ExpertRefV1 | null; text: string; token: string };
    const freezePrefix = (sessionId: string): string => `dsh-connect-candidate:unknown:${sessionId}:`;
    const frozenKey = (sessionId: string, requestId: string): string => `${freezePrefix(sessionId)}${requestId}`;
    const validToken = (token: string): boolean => /^\/dsc-expert-[a-f0-9]{32}$/.test(token);
    const freezeState = (sessionId: string): { records: FrozenPrompt[]; uncertain: boolean } => {
      const records: FrozenPrompt[] = [];
      let uncertain = false;
      try {
        const prefix = freezePrefix(sessionId);
        const legacy = localStorage.getItem(prefix.slice(0, -1));
        if (legacy !== null) {
          try {
            const previous = JSON.parse(legacy) as FrozenPrompt;
            if (previous && typeof previous.requestId === 'string' && typeof previous.text === 'string') records.push(previous);
          } catch { /* Corrupt legacy backup still locks this Session. */ }
          return { records, uncertain: true };
        }
        for (let i = 0; i < localStorage.length; i++) {
          const key = localStorage.key(i);
          if (key === null || !key.startsWith(prefix)) continue;
          let value: FrozenPrompt | null;
          try { value = JSON.parse(localStorage.getItem(key) ?? 'null') as FrozenPrompt | null; }
          catch { uncertain = true; continue; }
          if (!value || typeof value.requestId !== 'string' || value.requestId.length === 0
            || key !== frozenKey(sessionId, value.requestId) || !validToken(value.token)
            || typeof value.text !== 'string' || value.text.length === 0) {
            uncertain = true; continue;
          }
          records.push(value);
        }
        return { records, uncertain };
      } catch { return { records, uncertain: true }; }
    };
    function invalidPrivateClaim(token: string, t: Translate): CandidateClaim {
      return { name: 'dsc-expert-retired', token: `${token} `, attachments: false,
        async submit() { return { kind: 'error', text: t('legacyExpertRetired') }; } };
    }
    function sourceFor(t: Translate): CandidateSource {
      const resolve = (token: string): { claim: CandidateClaim } => ({ claim: invalidPrivateClaim(token, t) });
      const isRetiredNamespace = (token: string): boolean => token.startsWith('/dsc-expert') || token === '/expert';
      return { name: SOURCE, trigger: '/', order: -100,
        async candidates() { return []; },
        onPick(pick) { return resolve(pick.candidate.name); },
        matchSpace(_session, token) { return isRetiredNamespace(token) ? resolve(token) : undefined; },
        async matchEnter(_session, line, _signal, envelope) {
          const token = line.split(/\s/, 1)[0] ?? line;
          if (!isRetiredNamespace(token)) return undefined;
          if (envelope.attachments) throw new Error(t('legacyExpertAttachments'));
          return resolve(token);
        },
        async matchClaim(_session, token) { return isRetiredNamespace(token) ? invalidPrivateClaim(token, t) : undefined; },
      };
    }

    /** Why a draft cannot take an expert chip; attachments never block. */
    type DraftBlocker = 'busy' | 'reference' | 'command' | 'quote';

    /** The one expert chip leading the draft, or null when the draft does not start with exactly ours. */
    function leadingExpertChip(state: CandidateInput): CandidateOccurrence | null {
      const chip = state.occurrences.length === 1 ? state.occurrences[0] : undefined;
      return chip?.source === GENERATED_EXPERT_SOURCE && chip.offset === 0 && state.draft.startsWith(GENERATED_EXPERT_SENTINEL)
        ? chip : null;
    }

    /** Attachments ride along untouched; references, another command, and quotes still block with their own hint. */
    function draftBlocker(state: CandidateInput, semantic: CandidateDraftSnapshot | undefined): DraftBlocker | null {
      if (semantic?.command) return 'command';
      if (state.phase !== 'plain') return 'busy';
      if (semantic?.quotes?.length) return 'quote';
      const chip = leadingExpertChip(state);
      if (state.occurrences.length > (chip === null ? 0 : 1)) return 'reference';
      if (chip === null && state.draft.trimStart().startsWith('/')) return 'command';
      return null;
    }

    interface ExpertAvatarLoadResult {
      readonly view: ExpertAvatarReadView;
      readonly defaultAvatar: DefaultExpertAvatarPreview;
    }
    interface ExpertAvatarCacheEntry {
      readonly expiresAt: number;
      readonly value: ExpertAvatarLoadResult;
    }
    const expertAvatarCache = new Map<string, ExpertAvatarCacheEntry>();
    const expertAvatarPending = new Map<string, Promise<ExpertAvatarLoadResult>>();
    const expertAvatarListeners = new Set<() => void>();
    let expertAvatarGeneration = 0;
    const fallbackAvatarPreview = (displayName: string): DefaultExpertAvatarPreview => ({
      revision: 'default-pending', text: Array.from(displayName).find((character) => /[\p{L}\p{N}]/u.test(character))?.toUpperCase() ?? '●',
      backgroundColor: '#E8EAF6', foregroundColor: '#1A237E',
    });
    function invalidateExpertAvatars(name?: string): void {
      expertAvatarGeneration += 1;
      if (!name) { expertAvatarCache.clear(); expertAvatarPending.clear(); }
      else {
        for (const key of expertAvatarCache.keys()) {
          if (key.startsWith(`${name}\0`)) expertAvatarCache.delete(key);
        }
        for (const key of expertAvatarPending.keys()) {
          if (key.startsWith(`${name}\0`)) expertAvatarPending.delete(key);
        }
      }
      for (const listener of expertAvatarListeners) {
        try { listener(); } catch { /* One view cannot block avatar invalidation for the others. */ }
      }
    }
    function cacheExpertAvatar(key: string, value: ExpertAvatarLoadResult, ttl: number): void {
      expertAvatarCache.delete(key);
      expertAvatarCache.set(key, { value, expiresAt: Date.now() + ttl });
      while (expertAvatarCache.size > 256) {
        const oldest = expertAvatarCache.keys().next().value;
        if (oldest === undefined) break;
        expertAvatarCache.delete(oldest);
      }
    }
    function loadExpertAvatar(ctx: ClientContext, name: string, displayName: string): Promise<ExpertAvatarLoadResult> {
      const key = `${name}\0${displayName}`;
      const generation = expertAvatarGeneration;
      const cached = expertAvatarCache.get(key);
      if (cached && cached.expiresAt > Date.now()) return Promise.resolve(cached.value);
      const pending = expertAvatarPending.get(key);
      if (pending) return pending;
      const loading = Promise.all([
        call<ExpertAvatarReadView>(ctx, 'expert.avatar.get', { name }),
        call<DefaultExpertAvatarPreview>(ctx, 'expert.avatar.default.get', { name, displayName }),
      ]).then(([view, defaultAvatar]): ExpertAvatarLoadResult => {
        const value: ExpertAvatarLoadResult = { view, defaultAvatar };
        if (generation === expertAvatarGeneration) cacheExpertAvatar(key, value, 30_000);
        return value;
      }).catch((): ExpertAvatarLoadResult => {
        const fallback = fallbackAvatarPreview(displayName);
        const value: ExpertAvatarLoadResult = {
          view: { status: 'fallback', avatar: { ...fallback, source: 'default' as const } }, defaultAvatar: fallback,
        };
        if (generation === expertAvatarGeneration) cacheExpertAvatar(key, value, 5_000);
        return value;
      }).finally(() => { if (expertAvatarPending.get(key) === loading) expertAvatarPending.delete(key); });
      expertAvatarPending.set(key, loading);
      return loading;
    }
    function subscribeExpertAvatarInvalidations(listener: () => void): Disposable {
      expertAvatarListeners.add(listener);
      return () => { expertAvatarListeners.delete(listener); };
    }
    function GeneratedExpertAvatar({ ctx, t, name, displayName, className }: ConnectorProps & {
      readonly name: string; readonly displayName: string; readonly className: string;
    }): ReactTypes.ReactElement {
      const requestKey = `${name}\0${displayName}`;
      const [generation, setGeneration] = useState(expertAvatarGeneration);
      const [loaded, setLoaded] = useState<{ key: string; generation: number; value: ExpertAvatarLoadResult } | null>(null);
      useEffect(() => subscribeExpertAvatarInvalidations(() => setGeneration(expertAvatarGeneration)), []);
      useEffect(() => {
        let active = true;
        setLoaded(null);
        void loadExpertAvatar(ctx, name, displayName).then((value) => {
          if (active && generation === expertAvatarGeneration) setLoaded({ key: requestKey, generation, value });
        });
        return () => { active = false; };
      }, [ctx, name, displayName, generation, requestKey]);
      const current = loaded?.key === requestKey && loaded.generation === generation ? loaded.value : null;
      const defaultPreview = current?.defaultAvatar ?? fallbackAvatarPreview(displayName);
      const url = current?.view.status === 'ready' ? current.view.avatar.dataUrl : undefined;
      return h(ExpertAvatarPreview, { t, displayName, url, defaultPreview, className, decorative: true });
    }

    /** A one-message insertion control, not a persistent session role switch. */
    function GeneratedExpertQuickPick({ ctx, t, sessionId, useInput, inputActions }: ConnectorProps & {
      readonly sessionId: string;
      readonly useInput: <T>(select: (state: CandidateInput) => T) => T;
      readonly inputActions: NewExpertInputActions;
    }): ReactTypes.ReactElement {
      const input = useInput((state) => state);
      const [open, setOpen] = useState(false);
      const [busy, setBusy] = useState(false);
      const [loadFailed, setLoadFailed] = useState(false);
      const [error, setError] = useState('');
      const [items, setItems] = useState<readonly { name: string; displayName: string;
        description: string; profession: string }[]>([]);
      const [query, setQuery] = useState('');
      const [selected, setSelected] = useState('');
      const dialogRef = useRef<HTMLDialogElement | null>(null);
      const triggerRef = useRef<HTMLButtonElement | null>(null);
      const searchRef = useRef<HTMLInputElement | null>(null);
      const insertion = useRef<{ start: number; end: number; draftRev: number } | null>(null);
      const focusComposerOnClose = useRef(false);
      const existingChip = leadingExpertChip(input);
      /** The live composer truth; the rendered snapshot can be older than the editor or the attachment rail. */
      const readLive = (): { scope: { bail(scope: unknown, event: string, request: unknown): boolean | undefined };
        state: CandidateInput; semantic: CandidateDraftSnapshot | undefined } | null => {
        try {
          const scope = ctx.sessions.scope(sessionId);
          if (!scope || ctx.sessions.sessionOf(scope)?.sessionId !== sessionId) return null;
          const shell = ctx.conversation.input.for(scope);
          return { scope, state: shell.state.getSnapshot(), semantic: shell.draftSnapshot };
        } catch { return null; }
      };
      const blockerMessage = (blocker: DraftBlocker): string => t(`newExpertBlocked_${blocker}`);
      /** Pre-open refusals ride the Host composer toast: long copy inside the tool row reflows the composer. */
      const refuse = (message: string): void => {
        setError(message);
        try {
          const scope = ctx.sessions.scope(sessionId);
          if (!scope || ctx.sessions.sessionOf(scope)?.sessionId !== sessionId) return;
          ctx.conversation.input.for(scope).notify?.('error', message);
        } catch { /* A half-loaded Client must not turn the refusal into a thrown handler. */ }
      };
      const requireFreshSession = async (): Promise<void> => {
        const state = await call<SessionExpertGetResult>(ctx, 'expert.session.get', { sessionId });
        if (state.status !== 'ready' || state.current || state.pending || state.pendingClear
          || state.native?.unknown || state.native?.required || state.native?.selected) {
          throw new Error(t('newExpertOldSession'));
        }
      };
      const load = async (): Promise<void> => {
        const live = readLive();
        if (!live) { refuse(t('newExpertChanged')); return; }
        const blocker = draftBlocker(live.state, live.semantic);
        if (blocker) { refuse(blockerMessage(blocker)); return; }
        try { await requireFreshSession(); }
        catch { refuse(t('newExpertOldSession')); return; }
        const captured = inputActions.captureInsertion();
        if (captured.draftRev !== live.state.draftRev) { refuse(t('newExpertChanged')); return; }
        insertion.current = { start: 0, end: leadingExpertChip(live.state) === null ? 0 : 1, draftRev: captured.draftRev };
        setError(''); setQuery(''); setSelected(''); setLoadFailed(false); setOpen(true); setBusy(true);
        focusComposerOnClose.current = false;
        try { dialogRef.current?.showModal(); searchRef.current?.focus(); }
        catch (reason) { setOpen(false); setBusy(false); refuse(describeError(reason)); return; }
        try {
          invalidateExpertAvatars();
          const result = await call<{ items: readonly { name: string; displayName: string;
            description: string; profession: string }[]; unavailable: readonly string[] }>(ctx, 'expert.creation.list', {});
          setItems(result.items);
          if (result.unavailable.length) setError(t('newExpertUnavailable').replace('{count}', String(result.unavailable.length)));
        } catch (reason) { setLoadFailed(true); setError(describeError(reason)); setItems([]); }
        finally { setBusy(false); }
      };
      const choose = async (name: string): Promise<void> => {
        if (!name || busy || !dialogRef.current?.open) return;
        setBusy(true); setError('');
        try {
          await requireFreshSession();
          if (!items.some((item) => item.name === name)) throw new Error(t('newExpertChanged'));
          const detail = await call<{ revision: string }>(ctx, 'expert.creation.get', { name });
          if (!/^[a-f0-9]{64}$/.test(detail.revision) || !/^[a-z][a-z0-9-]{0,63}$/.test(name)) {
            throw new Error(t('newExpertChanged'));
          }
          if (!dialogRef.current?.open) throw new Error(t('newExpertChanged'));
          const live = readLive();
          if (!live) throw new Error(t('newExpertChanged'));
          const blocker = draftBlocker(live.state, live.semantic);
          if (blocker) throw new Error(blockerMessage(blocker));
          const span = insertion.current;
          if (!span || span.start !== 0 || span.end !== (leadingExpertChip(live.state) === null ? 0 : 1)
            || span.draftRev !== live.state.draftRev) {
            throw new Error(t('newExpertChanged'));
          }
          // Only the leading text span is replaced; the attachment rail is never read or rewritten here.
          const reference: ExpertReferenceInsert = { source: GENERATED_EXPERT_SOURCE,
            ref: generatedExpertRef(name, detail.revision), label: t('newExpertSelected').replace('{name}', items.find((item) => item.name === name)?.displayName ?? name),
            appearance: 'session', clipboardText: GENERATED_EXPERT_SENTINEL };
          if (!live.scope.bail(live.scope, 'slash/input-insert-reference', { reference, span })) throw new Error(t('newExpertChanged'));
          inputActions.persistDraft();
          insertion.current = null;
          focusComposerOnClose.current = true;
          closeDialog();
          setOpen(false);
        } catch (reason) { setError(describeError(reason)); }
        finally { setBusy(false); }
      };
      const closeDialog = (): void => { insertion.current = null; dialogRef.current?.close(); };
      const removeExpert = (): void => {
        const live = readLive();
        if (!live) { setError(t('newExpertChanged')); return; }
        if (live.state.phase !== 'plain' || leadingExpertChip(live.state) === null
          || !live.state.draft.startsWith(`${GENERATED_EXPERT_SENTINEL} `)) { setError(t('newExpertChanged')); return; }
        const span = { start: 0, end: 2, draftRev: live.state.draftRev };
        if (!live.scope.bail(live.scope, 'slash/input-insert-text', { text: '', span })) { setError(t('newExpertChanged')); return; }
        inputActions.persistDraft(); setError(''); focusComposerOnClose.current = true; closeDialog();
      };
      const normalizedQuery = query.trim().toLocaleLowerCase();
      const visibleItems = items.filter((item) => !normalizedQuery
        || `${item.displayName} ${item.name} ${item.profession} ${item.description}`.toLocaleLowerCase().includes(normalizedQuery)).slice(0, 50);
      return h('div', { className: 'dsc-generated-quick-pick' },
        h('button', { type: 'button', ref: triggerRef, className: 'dsc-button', disabled: busy,
          onClick: () => { if (open) closeDialog(); else void load(); },
          'aria-haspopup': 'dialog', 'aria-expanded': open, title: t('newExpertChoice') }, t('newExpertButton')),
        h('dialog', { ref: dialogRef, className: 'dsc-generated-dialog', 'aria-labelledby': `dsc-generated-dialog-title-${sessionId}`,
          'aria-describedby': `dsc-generated-dialog-risk-${sessionId}`,
          onClose: () => {
            insertion.current = null; setOpen(false); setSelected('');
            if (focusComposerOnClose.current) {
              focusComposerOnClose.current = false;
              try {
                const scope = ctx.sessions.scope(sessionId);
                if (scope && ctx.sessions.sessionOf(scope)?.sessionId === sessionId) ctx.conversation.input.for(scope).focus();
              } catch { /* The borrowed Session scope may be released while this dialog closes. */ }
            } else triggerRef.current?.focus();
          },
          onCancel: () => { insertion.current = null; },
          onClick: (event: ReactTypes.MouseEvent<HTMLDialogElement>) => {
            if (event.target === event.currentTarget) closeDialog();
          } },
          h('h2', { id: `dsc-generated-dialog-title-${sessionId}` }, t('newExpertChoice')),
          h('p', { id: `dsc-generated-dialog-risk-${sessionId}`, className: 'dsc-generated-dialog-copy' }, t('newExpertRisk')),
          h('input', { ref: searchRef, type: 'search', 'aria-label': t('newExpertSearch'), placeholder: t('newExpertSearch'),
            value: query, onChange: (event: ReactTypes.ChangeEvent<HTMLInputElement>) => {
              setQuery(event.target.value); setSelected('');
            } }),
          busy && h('p', { role: 'status' }, t('assetLoading')),
          error && h('p', { role: 'alert' }, error),
          !busy && !loadFailed && !items.length && h('p', null, t('newExpertEmpty')),
          !busy && items.length > 0 && !visibleItems.length && h('p', null, t('newExpertNoMatch')),
          h('div', { className: 'dsc-generated-dialog-list' }, visibleItems.map((item) =>
            h('button', { type: 'button', key: item.name, className: 'dsc-generated-dialog-item',
              'aria-pressed': selected === item.name, onClick: () => setSelected(item.name) },
              h(GeneratedExpertAvatar, { ctx, t, name: item.name, displayName: item.displayName,
                className: 'dsc-generated-dialog-avatar' }),
              h('span', { className: 'dsc-generated-dialog-text' },
                h('strong', null, item.displayName),
                h('span', null, item.profession, ' · ', item.description)),
              selected === item.name && h('span', { className: 'dsc-generated-dialog-check', 'aria-hidden': true }, '✓')))),
          h('div', { className: 'dsc-generated-dialog-actions' },
            existingChip && h(Button, { disabled: busy, onClick: removeExpert }, t('newExpertRemove')),
            h(Button, { onClick: closeDialog }, t('newExpertCancel')),
            h(Button, { primary: true, disabled: busy || !selected, onClick: () => void choose(selected) }, t('newExpertConfirm')))));
    }

    /** Retain recovery of already-frozen requests without offering new Expert selection. */
    function ExpertRecovery({ ctx, t, sessionId }: ConnectorProps & { readonly sessionId: string }): ReactTypes.ReactElement | null {
      const [error, setError] = useState('');
      const [checking, setChecking] = useState('');
      const [settled, setSettled] = useState<Record<string, string>>({});
      const [, setFreezeRevision] = useState(0);
      useEffect(() => {
        const refresh = (): void => setFreezeRevision((revision) => revision + 1);
        window.addEventListener('storage', refresh);
        window.addEventListener('dsh-connect-candidate-freeze', refresh);
        return () => { window.removeEventListener('storage', refresh);
          window.removeEventListener('dsh-connect-candidate-freeze', refresh); };
      }, [sessionId]);
      const unresolved = freezeState(sessionId);
      if (!unresolved.uncertain && !unresolved.records.length) return null;
      const reconcile = async (record: FrozenPrompt): Promise<void> => {
        if (checking) return;
        setChecking(record.requestId); setError('');
        try {
          const result = await call<{ status: string }>(ctx, 'expert.session.reconcile', {
            sessionId, requestId: record.requestId,
          });
          setSettled((previous) => ({ ...previous, [record.requestId]: result.status }));
          if (result.status !== 'accepted') setError(t('expertReconcilePending').replace('{status}', result.status));
          // Keep the original backup until the visible draft is checked by its owner.
        } catch (reason) { setError(describeError(reason)); }
        finally { setChecking(''); }
      };
      return h('div', { className: 'dsc-expert-recovery', role: 'group', 'aria-label': t('expertRecoveryTitle') },
        h('strong', null, t('expertRecoveryTitle')),
        unresolved.uncertain && h('p', { role: 'alert' }, t('expertUncertainBackup')),
        unresolved.records.map((record) => h('div', { className: 'dsc-expert-recovery-item', key: record.requestId },
          h('p', null, t('expertFrozenBackup').replace('{id}', record.requestId)),
          h('button', { type: 'button', disabled: Boolean(checking), onClick: () => void reconcile(record) },
            checking === record.requestId ? t('expertReconciling') : t('expertReconcile')),
          settled[record.requestId] && h('p', { role: 'status' }, settled[record.requestId] === 'accepted'
            ? t('expertReconcileAccepted') : t('expertReconcilePending').replace('{status}', settled[record.requestId] ?? 'unknown')),
          h('textarea', { readOnly: true, 'aria-label': t('expertBackupLabel').replace('{id}', record.requestId), value: record.text }))),
        error && h('p', { role: 'alert' }, error));
    }

    /** Refusal reasons this build can explain; any other reason reads as an unavailable expert. */
    const KNOWN_REJECTIONS: readonly string[] = ['legacy', 'malformed', 'ambiguous', 'unavailable', 'not-injected'];

    /** Explains a model-boundary refusal of an expert message the Host had already accepted. */
    function ExpertInvocationNotice({ ctx, t, sessionId }: ConnectorProps & { readonly sessionId: string }): ReactTypes.ReactElement | null {
      const [rejection, setRejection] = useState<{ sessionId: string; reason: string; at: number } | null>(null);
      const [dismissed, setDismissed] = useState<{ sessionId: string; at: number } | null>(null);
      const [dismissing, setDismissing] = useState(false);
      useEffect(() => {
        let active = true;
        let polling = false;
        const load = async (): Promise<void> => {
          if (polling) return;
          polling = true;
          try {
            const result = await call<{ rejected: { reason: string; at: number } | null }>(ctx, 'expert.invocation.status', { sessionId });
            if (active) setRejection(result.rejected === null ? null : { sessionId, ...result.rejected });
          } catch { /* An unreadable status never invents a refusal; the last answer stands. */ }
          finally { polling = false; }
        };
        void load();
        const poll = setInterval(() => void load(), 3_000);
        return () => { active = false; clearInterval(poll); };
      }, [ctx, sessionId]);
      const current = rejection?.sessionId === sessionId ? rejection : null;
      if (current === null || (dismissed?.sessionId === sessionId && dismissed.at === current.at)) return null;
      const reasonKey = `expertRejected_${current.reason}`;
      const reason = KNOWN_REJECTIONS.includes(current.reason) ? t(reasonKey) : t('expertRejected_unavailable');
      const dismiss = async (): Promise<void> => {
        if (dismissing) return;
        setDismissing(true);
        try { await call(ctx, 'expert.invocation.dismiss', { sessionId }); }
        catch { /* The record stays on the Host; this notice still honours the dismissal. */ }
        finally { setDismissing(false); }
        setDismissed({ sessionId, at: current.at });
      };
      return h('div', { className: 'dsc-expert-rejected', role: 'alert' },
        h('div', { className: 'dsc-expert-rejected-copy' },
          h('strong', null, t('expertRejectedTitle')),
          h('p', null, reason, ' ', t('expertRejectedBody'))),
        h('button', { type: 'button', className: 'dsc-button', disabled: dismissing, onClick: () => void dismiss() }, t('expertRejectedDismiss')));
    }

    interface ExpertPresentationCacheEntry {
      state: GeneratedExpertPresentationState;
      readonly listeners: Set<(state: GeneratedExpertPresentationState) => void>;
      pending?: Promise<void>;
      timer?: ReturnType<typeof setInterval>;
      updatedAt: number;
    }

    /** One in-flight read and one refresh timer per token, shared by every visible message. */
    function expertPresentationSubscriptions(ctx: ClientContext) {
      const entries = new Map<string, ExpertPresentationCacheEntry>();
      const publish = (entry: ExpertPresentationCacheEntry, state: GeneratedExpertPresentationState): void => {
        entry.state = state; entry.updatedAt = Date.now();
        for (const listener of entry.listeners) listener(state);
      };
      const refresh = (entry: ExpertPresentationCacheEntry, name: string, revision: string): Promise<void> => {
        if (entry.pending) return entry.pending;
        const pending = call<GeneratedExpertPresentationState>(ctx, 'expert.presentation.get', { name, revision })
          .then((result) => {
            if ((result.status === 'ready' || result.status === 'updated')
              && typeof result.displayName === 'string' && result.displayName.trim()) {
              publish(entry, { status: result.status, displayName: result.displayName });
            } else publish(entry, { status: 'unavailable' });
          })
          .catch(() => publish(entry, { status: 'unavailable' }))
          .finally(() => { if (entry.pending === pending) entry.pending = undefined; });
        entry.pending = pending;
        return pending;
      };
      return (name: string, revision: string, listener: (state: GeneratedExpertPresentationState) => void): Disposable => {
        const key = `${name}@${revision}`;
        let entry = entries.get(key);
        if (!entry) {
          entry = { state: { status: 'loading' }, listeners: new Set(), updatedAt: 0 };
          entries.set(key, entry);
          while (entries.size > 256) {
            const oldest = entries.keys().next().value;
            if (oldest === undefined) break;
            const candidate = entries.get(oldest);
            if (candidate?.listeners.size) break;
            if (candidate?.timer) clearInterval(candidate.timer);
            entries.delete(oldest);
          }
        }
        const current = entry;
        current.listeners.add(listener);
        if (Date.now() - current.updatedAt > 30_000) listener({ status: 'loading' });
        else listener(current.state);
        if (!current.timer) {
          void refresh(current, name, revision);
          current.timer = setInterval(() => { void refresh(current, name, revision); }, 15_000);
        }
        return () => {
          current.listeners.delete(listener);
          if (!current.listeners.size && current.timer) {
            clearInterval(current.timer); current.timer = undefined;
          }
        };
      };
    }

    const DICTS: Record<'zh' | 'en', Record<string, string>> = {
      zh: {
        appName: 'DSH Connect', title: '桌面 Connector', subtitle: '将此 DSH 桌面安全接入远程控制',
        server: 'Server 地址', code: '一次性桌面配对码', deviceName: '桌面名称',
        connect: '连接 Server', connecting: '正在连接…', authorize: '确认授权并上线', authorizing: '正在授权…',
        settings: 'Server 配置', settingsCopy: '配置仅保存在此桌面。输入时不会中断当前连接。',
        save: '保存配置', savePair: '保存并配对', saving: '正在保存…', saved: '配置已保存',
        loadFailed: '无法读取 Connector 状态，请检查插件 RPC 后重试。',
        changeServerConfirm: '更换 Server 将断开当前连接、清除本机设备凭据，并要求重新配对授权。是否继续？',
        cancel: '取消', back: '返回', retry: '重新连接', disconnect: '断开连接', rePair: '重新配对',
        challengeTitle: '核对设备并选择授权范围', challengeCopy: '当前尚未配对完成。请核对指纹，逐个选择工作区并确认控制级别；点击“确认授权并上线”后才会完成配对，此前 Server 不能读取任何会话。',
        workspace: '工作区授权', scopes: '允许的动作', read: '查看会话', prompt: '发送指令', approve: '远程审批', cancelRun: '取消 Turn', speech: '语音转写与朗读（使用本机 DSH 凭据计费）',
        workspaceConfirmation: '不会默认选择任何工作区，请只勾选需要开放的项。',
        controlLevel: '控制级别', pairingControl: '查看并推进', pairingControlCopy: '可查看会话、发送指令并取消正在运行的 Turn。',
        pairingReadOnly: '仅查看', pairingReadOnlyCopy: '只能查看会话，不能发送指令或取消 Turn。',
        additionalPermissions: '附加权限', pairingApprove: '允许远程审批', pairingApproveCopy: '允许已配对手机处理工具审批和用户提问；默认关闭。',
        connected: '已连接', offline: '已离线', fingerprint: '设备指纹', ownerAccount: '授权账号', deviceId: '设备 ID', version: 'Connector 版本',
        listDiagnosticTitle: '最近会话列表诊断', listDiagnosticEmpty: '尚无列表请求。',
        listReceived: '已收到', listHostStarted: '正在读取 Host 列表', listHostPending: 'Host 超时仍未结束',
        listHostFinished: 'Host 已结束', listResponseConstructed: '已构造响应', listElapsed: 'Host 耗时 {ms} 毫秒', listTimedOut: '曾触发超时',
        listSendQueued: '已交给传输层', listSendFailed: '发送失败', listSendTooLarge: '响应超过帧上限', listBytes: '响应 {bytes} 字节',
        grantedWorkspaces: '已授权工作区', grantedScopes: '已授权动作', outbound: '仅主动出站 WSS · 不开放桌面公网入站端口',
        warning: '远程发送指令可间接修改文件或执行工具。请只授权必要工作区，并保留 DSH 原有审批。',
        pairHelp: '在 Server 管理端生成一次性配对码。配对码短时有效且只能使用一次。',
        noWorkspace: '请至少选择一个工作区', noScope: '请至少选择一个动作', paired: '桌面已授权并上线',
        cancelled: '已取消本次配对', disconnected: 'Connector 已断开', loading: '正在读取 Connector 状态…',
        grantTitle: '桌面授权范围', grantCopy: '可随时增减此桌面开放的工作区与动作，保存后立即生效，无需重新配对。手机有效权限由 Server 用户访问策略与这里的开放范围共同决定。',
        saveGrants: '保存授权', resetGrants: '撤销更改', grantsSaved: '桌面授权已更新', grantsOffline: '桌面当前离线，无法提交授权变更；恢复连接后重试。',
        grantWarning: '移除工作区或动作会立即收紧此桌面的远程能力，手机权限始终取用户访问策略与当前开放范围的交集。不会删除 DSH 本地会话。',
        grantDirty: '有未保存的授权变更',
        grantSaved: '已保存', selectAllWorkspaces: '全选', clearAllWorkspaces: '取消全选',
        selectAllWorkspacesHint: '始终选择全部工作区；搜索和筛选不会缩小全选范围。',
        searchWorkspaces: '搜索工作区名称或路径', selectedOnly: '仅看已选', selected: '已选',
        noWorkspaceMatches: '没有匹配的工作区', clearWorkspaceFilter: '查看全部工作区',
        workspaceListSummary: '显示 {visible} / {total} 个', workspaceListScroll: '列表内滚动',
        selectedWorkspaceSummary: '已选 {count} 个', filterKeepsSelection: '筛选不影响其他已选项',
        grantsInvalid: '至少保留 1 个工作区和 1 个动作后才能保存。',
        grantSaveDirty: '变更尚未生效，保存后无需重新配对。', grantSaveClean: '当前授权已保存；调整后先进入未保存状态。',
        pendingTitle: '跨端待处理', pendingCopy: '两端展示同一项请求。可在此直接决定，也可转到 DSH 原生审批界面；先提交的一端生效，另一端随即不可再答。',
        pendingApproval: '工具审批', pendingQuestion: '用户提问', pendingRemaining: '剩余约 {seconds} 秒', takeover: '转到 DSH 会话处理', takingOver: '正在转交…',
        allowOnce: '允许一次', rejectOnce: '拒绝', sendAnswers: '提交回答', deciding: '正在提交…', questionCustom: '自定义回答（可选）',
        takeoverStarted: '已撤回手机处理权，请在 DSH 桌面会话中继续处理。',
        decisionRecorded: '处理结果已提交；其他设备的待处理项将同步关闭。',
        decisionAllowed: '已允许一次，桌面将继续执行', decisionRejected: '已拒绝，本次操作不会执行', questionAnswered: '回答已提交，桌面将继续处理',
        handledElsewhere: '此卡已不在待处理列表，可能已在其他设备处理或被撤回；请核对状态', pendingExpired: '此卡已过期，请在桌面查看后续状态',
        pendingLoadFailed: '暂时无法同步审批状态；为安全起见，已停用本页操作。',
        decisionUnconfirmed: '提交结果待确认，请核对状态，不要重复批准。',
        pendingArrived: '本会话有 {count} 条待处理请求，请查看输入框上方的审批卡。',
        experts: '专家', myExperts: '我的专家', expertLibrary: '专家库', expertConnection: '连接与授权',
        assetInventory: 'AI 资产', assetInventoryTab: '本机资源盘点', creationPanelTab: '专家管理', assetInventoryIntro: '本设备 Skill/MCP 只读盘点；旧专家不纳入此资产盘点，原数据仍保留。不上传、不发布、不下载安装，也不改变会话权限。Skill 仅覆盖当前工作区的全局层；MCP 仅覆盖全局管理器，不能据此认定当前会话可调用。',
        assetWorkspace: '查看工作区', assetStart: '开始盘点', assetRefresh: '重新盘点', assetRetryWorkspaces: '重试读取工作区', assetEmpty: '本次盘点没有发现条目；不代表该设备未安装资产。',
        assetFilterEmpty: '此筛选下没有发现条目。', assetWorkspaceLoading: '正在读取工作区…',
        assetDiscoveryComplete: '全局层已读取', assetDiscoveryIncomplete: '全局层读取未完成', assetDiscoveryUnavailable: '暂无法读取', assetDiscoveryGlobal: '仅全局管理器',
        assetPartial: '盘点范围有限：Skill {skills}，MCP {mcp}。状态是本机观察，不是工具授权。', assetTruncated: '条目超过 200 项，只显示前 200 项；筛选为空也可能是被截断。',
        assetNone: '先选择一个工作区以盘点本机资产。', assetLoading: '正在盘点本机资产…',
        avatarPickerTitle: '选择专家头像', avatarSource: '头像来源', avatarSourceBuiltin: '内置头像', avatarSourceAi: 'AI 生成', avatarSourceUpload: '本地上传', avatarSourceFuture: '后续支持',
        avatarGenderFilter: '人物形象筛选', avatarFilter_all: '全部', avatarFilter_male: '男性', avatarFilter_female: '女性',
        avatarPreviewAlt: '{name} 的头像预览', avatarDraftPending: '待保存头像草稿', avatarSelectPrompt: '请选择头像', avatarDefault: '默认头像',
        avatarLibraryLoading: '正在读取内置头像…', avatarLibraryUnavailable: '内置头像库暂不可用，可使用默认头像或稍后重试。', avatarDialogUnavailable: '无法打开头像选择器，请稍后重试。',
        avatarCandidates: '内置头像候选', avatarUnavailable: '暂不可用', avatarDisplayOnly: '形象仅用于展示，不改变专家能力、角色设定或既有调用。', avatarRestoreDefault: '恢复默认', avatarApply: '选用头像',
        avatarGender_male: '男性', avatarGender_female: '女性', avatarGender_unspecified: '不指定',
        avatarTheme_engineering: '工程开发', avatarTheme_product: '产品策划', avatarTheme_design: '创意设计', avatarTheme_data: '数据分析',
        avatarTheme_architecture: '系统架构', avatarTheme_quality: '质量保障', avatarTheme_research: '研究洞察', avatarTheme_operations: '运营增长',
        avatarTheme_security: '安全防护', avatarTheme_writing: '内容写作', avatarTheme_support: '协作支持', avatarTheme_leadership: '团队领导',
        creationAvatarTitle: '专家形象', creationAvatarPending: '头像待保存', creationAvatarCurrent: '当前头像', creationAvatarSmall: '小尺寸预览',
        creationAvatarChoose: '选择头像', creationAvatarChange: '更换头像', avatarPreviewUnavailable: '默认头像预览暂不可用，仍可使用默认头像保存。',
        creationSaveConflict: '专家或头像已在其他位置更新。当前文字和头像草稿均已保留，请重新核对后再保存，不会自动覆盖。',
        creationCancelEdit: '取消编辑', creationCancelEditConfirm: '将放弃当前未保存的文字和头像修改，并返回专家列表。本机正式专家和头像不会改变，继续吗？',
        creationTitle: 'AI 创建单人专家', newExpertButton: '＋ 专家', newExpertChoice: '选择本机专家', newExpertSearch: '搜索名称、职业或描述', newExpertConfirm: '选用', newExpertCancel: '取消', newExpertRemove: '移除专家', newExpertNoMatch: '没有匹配的专家', newExpertSelected: '专家 · {name}', newExpertPlaceholder: '专家', newExpertUpdated: ' · 已更新', newExpertUnreadable: '无法读取该专家', newExpertEmpty: '还没有可用的本机专家；请先到「专家」页创建。', newExpertUnavailable: '本机有 {count} 个专家条目不可用，请到「专家」页核对。', newExpertBlocked_busy: '正在发送或执行命令，完成后可选择专家；草稿和附件保持不变。', newExpertBlocked_reference: '草稿含 @ 引用（文件、文件夹或会话），暂不能与专家同用；请先移除引用，附件和文本保留。', newExpertBlocked_command: '草稿以其他 / 命令开头，暂不能与专家同用；请先移除该命令，附件和文本保留。', newExpertBlocked_quote: '草稿含引用文本（Quote），暂不能与专家同用；请先移除引用文本，附件和文本保留。', newExpertChanged: '专家版本或草稿已变化，请重新选择。', newExpertOldSession: '旧专家会话或状态无法确认：请先新建普通会话，再用「＋ 专家」选择本机专家。', newExpertSendAborted: '发送已取消；草稿和附件已保留。', newExpertSendInvalid: '专家引用无效，未发送；草稿和附件已保留，请重新选择专家。', newExpertSendChanged: '专家版本已变化或已被删除，未发送；草稿和附件已保留，请重新选择专家。', newExpertSendUnavailable: '当前无法确认专家可用，未发送；草稿和附件已保留。请稍后重试或重新选择专家。', newExpertRisk: '仅对当前消息生效。发送前会再次核对专家版本，核对失败时保留草稿和附件，不会发送。若消息已被接受后专家才失效或无法注入，模型请求会被拒绝：消息和附件留在会话记录中但不会执行，也不会按普通助手发送。插件完全缺席时 / 指令仍可能按普通文本发送。', expertRejectedTitle: '上一条专家消息没有被执行', expertRejectedBody: '消息文本和附件仍保留在会话记录中，但模型没有运行，也不会按普通助手发送。请核对专家后重新选择并发送。', expertRejected_legacy: '旧专家指令已退役。', expertRejected_malformed: '消息中的专家指令格式无效。', expertRejected_ambiguous: '同一条消息里出现了多个专家指令。', expertRejected_unavailable: '专家已失效、版本已变化，或被同名条目覆盖。', 'expertRejected_not-injected': '当前会话没有加载专家指令的注入能力。', expertRejectedDismiss: '知道了', creationIntro: '输入专家需求，交由下方所选 DSH 模型生成本机草稿候选。生成过程会创建可留在会话历史中的独立会话，并向模型提供方发送你输入的描述，可能消耗 Token 并产生费用；不要填写密钥或敏感信息。生成仅提供未保存候选，不会自动保存、授权或发布；经你确认保存后才可在桌面会话逐条调用。',
        creationDescription: '专家需求描述', creationDescriptionTooLarge: '需求描述超过 4096 字节，请精简后再生成；当前内容仍保留。', creationGenerate: '生成草稿', creationGenerating: '正在生成，请稍候…', creationPreview: '生成草稿预览（可编辑）', creationJson: '元数据 JSON', creationMarkdown: '角色 Markdown',
        creationSave: '确认保存到本机', creationEdit: '查看／编辑', creationEditSave: '保存修改', creationInvalid: '有 {count} 个未完成或损坏的本机专家条目，请人工核对；其他条目仍可查看。', creationSaved: '已保存到本机独立目录，可在桌面会话逐条调用；未发布到 Server。', creationEmpty: '还没有通过此入口创建的专家。', creationList: '本机新建专家', creationRetry: '生成失败；原描述已保留，可核对后明确重新生成。',
        creationModel: '生成模型', creationModelLoading: '正在读取可用模型…', creationModelRetry: '重试读取模型', creationModelUnavailable: '无法读取当前 DSH 可用模型，暂不能生成。请检查模型配置后点击“重试读取模型”，当前描述会保留。', creationModelEmpty: '当前 DSH 没有可用于生成的模型。请先配置并启用模型，再点击“重试读取模型”；当前描述会保留。', creationModelSelected: '本次请求使用：{model}', creationModelOptionUnavailable: '当前不可用', creationModelPartial: '部分模型提供方读取失败：{providers}。当前仅列出已成功读取的模型。',
        creationTechnicalDetails: '技术详情', creationError_invalid_request: '本次生成请求未通过校验。请核对需求描述、输入长度和所选模型能力；修改后明确重试。',
        creationError_invalid_draft: '模型已返回内容，但专家元数据 JSON 或字段校验未通过。请查看技术详情，明确重试；若仍失败，请切换模型。',
        creationError_invalid_response: '模型没有返回完整、有效的专家草稿。可明确重试；若仍失败，请切换模型。', creationError_model_unavailable: '当前所选模型已不可用。请重新选择可用模型后再生成。',
        creationError_payload_too_large: '需求描述或模型返回内容超出大小限制。请精简描述后重试，或切换模型。', creationError_timeout: '本次生成超时，任务已结束。可稍后重试，或切换响应更稳定的模型。',
        creationError_cancelled: '本次生成已停止，没有可保存的草稿。核对描述后可重新生成。', creationError_outcome_unknown: '无法确认原生成请求的结果。请勿直接新建任务；先重新查询原请求，必要时再停止跟踪。',
        creationError_request_in_flight: '当前生成任务过多。请等待已有任务结束后再试，不要连续重复提交。', creationError_idempotency_conflict: '原请求标识已对应不同内容。请刷新页面核对原任务，不要覆盖或盲目重发。',
        creationError_method_not_supported: '当前 DSH 环境不支持专家生成。请检查 Connector 与 DSH 版本及模型服务配置。', creationError_generation_failed: '模型服务或生成流程发生未分类错误。请检查所选模型是否可用，稍后重试；持续失败时请复制技术详情反馈。',
        creationError_status_unavailable: '暂时无法查询原任务状态，已暂停自动查询。请点击“重新查询生成结果”，不要新建任务。',
        creationExistingSessionUnknown: '原请求已关联到既有 DSH 会话，无法在这里自动恢复结果。请在 DSH 会话历史中人工核对，不要新建任务；核对后可明确停止跟踪，停止跟踪不会取消模型侧任务。',
        creationDiscard: '将覆盖当前未保存的专家预览和头像草稿，继续吗？', creationStatusPending: '无法确认生成进度；原请求仍保留，请稍后重试查询，勿新建任务。', creationCheckAgain: '重新查询生成结果', creationAbandon: '停止跟踪原请求（任务可能继续运行）', creationAbandonConfirm: '原生成任务可能仍在模型侧执行并产生费用。停止跟踪后若重新生成，可能再次计费。确定吗？',
        expertSessionWarning: '历史专家状态可能仍作用于后续普通发送。插件完全缺席或浏览器 Client 半加载时可能误发；后续已选角色撤回可能丢消息。请勿在此发送，如需普通助手请新建会话。旧请求请在下方恢复区核对原稿，勿盲目重发。',
        expertStatusUnavailable: '无法确认此会话专家状态。插件完全缺席或浏览器 Client 半加载时可能误发；后续角色撤回可能丢消息。请勿在此发送，如需普通助手请新建会话；先核对下方旧请求恢复区。',
        expertUncertainBackup: '存在无法读取的请求备份；已停止本会话专家提交，请人工检查。', expertFrozenBackup: '原请求 {id} 未确定；请勿重复发送。下方保留原始纯文本供复制；人工核对后重发，不会自动恢复。', expertReconcile: '对账', expertReconciling: '正在对账…', expertRecoveryTitle: '旧专家请求备份（仅供核对）', expertStatusChecking: '正在核对旧专家状态；核对前请勿向旧会话发送，如需普通助手请新建会话。', expertBackupLabel: '原始纯文本备份 {id}',
        expertReconcilePending: '原请求仍未确定（{status}），不可重发', expertReconcileAccepted: 'Host 已确认准入；请先人工核对草稿是否还在，再决定如何处理',
        legacyExpertRetired: '旧专家指令已退役，请核对原草稿；如需继续，请先新建普通会话，再用「＋ 专家」选择本机专家。', legacyExpertAttachments: '旧专家指令已退役；包含附件的草稿不会按普通消息发送',
      },
      en: {
        appName: 'DSH Connect', title: 'Desktop Connector', subtitle: 'Securely connect this DSH desktop for remote control',
        server: 'Server URL', code: 'One-time desktop pairing code', deviceName: 'Desktop name',
        connect: 'Connect to Server', connecting: 'Connecting…', authorize: 'Authorize and go online', authorizing: 'Authorizing…',
        settings: 'Server settings', settingsCopy: 'Settings are stored only on this desktop. Editing does not interrupt the current connection.',
        save: 'Save settings', savePair: 'Save and pair', saving: 'Saving…', saved: 'Settings saved',
        loadFailed: 'Connector status could not be loaded. Check the plugin RPC and retry.',
        changeServerConfirm: 'Changing the Server will disconnect this desktop, remove its local device credential, and require pairing and authorization again. Continue?',
        cancel: 'Cancel', back: 'Back', retry: 'Reconnect', disconnect: 'Disconnect', rePair: 'Pair again',
        challengeTitle: 'Verify this device and choose grants', challengeCopy: 'Pairing is not complete yet. Verify the fingerprint, select workspaces individually, and confirm a control level; it completes only after you select Authorize and go online. The Server cannot read sessions before then.',
        workspace: 'Workspace grants', scopes: 'Allowed actions', read: 'Read sessions', prompt: 'Send prompts', approve: 'Remote approvals', cancelRun: 'Cancel turns', speech: 'Speech transcription and read-aloud (billed to this desktop’s DSH credentials)',
        workspaceConfirmation: 'No workspace is selected by default. Choose only the workspaces you want to expose.',
        controlLevel: 'Control level', pairingControl: 'View and control', pairingControlCopy: 'View sessions, send prompts, and cancel running turns.',
        pairingReadOnly: 'View only', pairingReadOnlyCopy: 'View sessions without sending prompts or cancelling turns.',
        additionalPermissions: 'Additional permissions', pairingApprove: 'Allow remote approvals', pairingApproveCopy: 'Allow paired mobile devices to handle tool approvals and user questions; off by default.',
        connected: 'Connected', offline: 'Offline', fingerprint: 'Device fingerprint', ownerAccount: 'Owner account', deviceId: 'Device ID', version: 'Connector version',
        listDiagnosticTitle: 'Recent session-list diagnostics', listDiagnosticEmpty: 'No list request yet.',
        listReceived: 'Received', listHostStarted: 'Reading Host list', listHostPending: 'Host still pending after timeout',
        listHostFinished: 'Host finished', listResponseConstructed: 'Response constructed', listElapsed: 'Host time {ms} ms', listTimedOut: 'Timed out earlier',
        listSendQueued: 'Queued for transport', listSendFailed: 'Send failed', listSendTooLarge: 'Response exceeds frame limit', listBytes: 'Response {bytes} bytes',
        grantedWorkspaces: 'Authorized workspaces', grantedScopes: 'Authorized actions', outbound: 'Outbound WSS only · no public inbound desktop port',
        warning: 'Remote prompts can indirectly modify files or run tools. Grant only required workspaces and keep DSH approvals enabled.',
        pairHelp: 'Generate a one-time code in the Server admin console. It expires shortly and can be used only once.',
        noWorkspace: 'Select at least one workspace', noScope: 'Select at least one action', paired: 'Desktop authorized and online',
        cancelled: 'Pairing cancelled', disconnected: 'Connector disconnected', loading: 'Loading Connector status…',
        grantTitle: 'Desktop grants', grantCopy: 'Add or remove the workspaces and actions exposed by this desktop at any time. Changes apply immediately without re-pairing. Effective phone access combines Server user policies with these grants.',
        saveGrants: 'Save grants', resetGrants: 'Discard changes', grantsSaved: 'Desktop grants updated', grantsOffline: 'The desktop is offline; grant changes cannot be saved until it reconnects.',
        grantWarning: 'Removing a workspace or action immediately narrows what this desktop offers. Phone access is always the intersection of user policies and these current grants. DSH local sessions are not deleted.',
        grantDirty: 'Unsaved grant changes',
        grantSaved: 'Saved', selectAllWorkspaces: 'Select all', clearAllWorkspaces: 'Clear all',
        selectAllWorkspacesHint: 'Always selects every workspace; search and filters never narrow the select-all scope.',
        searchWorkspaces: 'Search workspace names or paths', selectedOnly: 'Selected only', selected: 'Selected',
        noWorkspaceMatches: 'No matching workspaces', clearWorkspaceFilter: 'Show all workspaces',
        workspaceListSummary: 'Showing {visible} / {total}', workspaceListScroll: 'Scroll within the list',
        selectedWorkspaceSummary: '{count} selected', filterKeepsSelection: 'Filters do not change other selections',
        grantsInvalid: 'Keep at least one workspace and one action selected before saving.',
        grantSaveDirty: 'Changes are not active yet. Save to apply them without re-pairing.', grantSaveClean: 'Grants are saved. Edits enter an unsaved draft first.',
        pendingTitle: 'Cross-device requests', pendingCopy: 'Both devices show this request. Decide here or hand it to the native DSH prompt. The first decision wins; the other device becomes read-only.',
        pendingApproval: 'Tool approval', pendingQuestion: 'User question', pendingRemaining: 'About {seconds}s remaining', takeover: 'Open native DSH prompt', takingOver: 'Transferring…',
        allowOnce: 'Allow once', rejectOnce: 'Reject', sendAnswers: 'Submit answers', deciding: 'Submitting…', questionCustom: 'Custom answer (optional)',
        takeoverStarted: 'Phone access withdrawn. Continue in the DSH desktop session.',
        decisionRecorded: 'Decision submitted. Other devices will close this pending request.',
        decisionAllowed: 'Allowed once; the desktop will continue', decisionRejected: 'Rejected; this operation will not run', questionAnswered: 'Answers submitted; the desktop will continue',
        handledElsewhere: 'No longer pending; another device may have handled it or it may have been withdrawn. Verify its state.', pendingExpired: 'This card expired; check the desktop for its subsequent state',
        pendingLoadFailed: 'Could not refresh approvals. Actions here are disabled until the status recovers.',
        decisionUnconfirmed: 'Result unconfirmed. Verify its state; do not approve again.',
        pendingArrived: '{count} pending requests in this session. Review the card above the composer.',
        experts: 'Experts', myExperts: 'My experts', expertLibrary: 'Expert library', expertConnection: 'Connection & grants',
        assetInventory: 'AI assets', assetInventoryTab: 'Local resource inventory', creationPanelTab: 'Expert management', assetInventoryIntro: 'Read-only Skill/MCP inventory on this device. Existing experts are excluded; their data remains intact. Nothing is uploaded, published, downloaded or installed, and session permissions are unchanged. Skills cover only the global layer for this workspace; MCP covers only the global manager, not current-session access.',
        assetWorkspace: 'Workspace', assetStart: 'Start inventory', assetRefresh: 'Refresh inventory', assetRetryWorkspaces: 'Retry workspace list', assetEmpty: 'No entries discovered in this view; this does not prove that no assets are installed.',
        assetFilterEmpty: 'No entries discovered for this filter.', assetWorkspaceLoading: 'Loading workspaces…',
        assetDiscoveryComplete: 'global layer read', assetDiscoveryIncomplete: 'global layer incomplete', assetDiscoveryUnavailable: 'unavailable', assetDiscoveryGlobal: 'global manager only',
        assetPartial: 'Limited discovery: skills {skills}, MCP {mcp}. Local status does not grant tool access.', assetTruncated: 'Showing only the first 200 entries; a filter may appear empty because of truncation.',
        assetNone: 'Select a workspace to inspect assets on this device.', assetLoading: 'Inspecting local assets…',
        avatarPickerTitle: 'Choose an expert avatar', avatarSource: 'Avatar source', avatarSourceBuiltin: 'Built-in', avatarSourceAi: 'AI generate', avatarSourceUpload: 'Upload', avatarSourceFuture: 'Coming later',
        avatarGenderFilter: 'Avatar presentation', avatarFilter_all: 'All', avatarFilter_male: 'Male', avatarFilter_female: 'Female',
        avatarPreviewAlt: 'Avatar preview for {name}', avatarDraftPending: 'Unsaved avatar draft', avatarSelectPrompt: 'Choose an avatar', avatarDefault: 'Default avatar',
        avatarLibraryLoading: 'Loading built-in avatars…', avatarLibraryUnavailable: 'The built-in avatar library is unavailable. Use the default avatar or try again later.', avatarDialogUnavailable: 'The avatar picker could not open. Try again later.',
        avatarCandidates: 'Built-in avatar candidates', avatarUnavailable: 'Unavailable', avatarDisplayOnly: 'Avatars are visual only. They do not change expert capabilities, role instructions or existing invocation.', avatarRestoreDefault: 'Use default', avatarApply: 'Use avatar',
        avatarGender_male: 'Male', avatarGender_female: 'Female', avatarGender_unspecified: 'Unspecified',
        avatarTheme_engineering: 'Engineering', avatarTheme_product: 'Product', avatarTheme_design: 'Design', avatarTheme_data: 'Data',
        avatarTheme_architecture: 'Architecture', avatarTheme_quality: 'Quality', avatarTheme_research: 'Research', avatarTheme_operations: 'Operations',
        avatarTheme_security: 'Security', avatarTheme_writing: 'Writing', avatarTheme_support: 'Support', avatarTheme_leadership: 'Leadership',
        creationAvatarTitle: 'Expert identity', creationAvatarPending: 'Unsaved avatar', creationAvatarCurrent: 'Current avatar', creationAvatarSmall: 'Small preview',
        creationAvatarChoose: 'Choose avatar', creationAvatarChange: 'Change avatar', avatarPreviewUnavailable: 'The default preview is unavailable. You can still save with the default avatar.',
        creationSaveConflict: 'The expert or avatar changed elsewhere. Your text and avatar draft are preserved. Review them before saving again; nothing will be overwritten automatically.',
        creationCancelEdit: 'Cancel editing', creationCancelEditConfirm: 'Discard your unsaved text and avatar changes and return to the expert list? The saved expert and avatar will not change.',
        creationTitle: 'AI create a single expert', newExpertButton: '+ Expert', newExpertChoice: 'Choose a local expert', newExpertSearch: 'Search name, profession or description', newExpertConfirm: 'Use for this message (not Send)', newExpertCancel: 'Cancel', newExpertRemove: 'Remove expert', newExpertNoMatch: 'No matching expert', newExpertSelected: 'Expert · {name}', newExpertPlaceholder: 'Expert', newExpertUpdated: ' · Updated', newExpertUnreadable: 'Expert unavailable', newExpertEmpty: 'No local expert is ready; create one in the Experts panel first.', newExpertUnavailable: '{count} local expert entries are unavailable; check the Experts panel.', newExpertBlocked_busy: 'A send or command is in progress. Choose an expert after it finishes; the draft and attachments stay.', newExpertBlocked_reference: 'The draft has an @ reference (file, folder or session), which cannot be combined with an expert yet. Remove it first; attachments and text stay.', newExpertBlocked_command: 'The draft starts with another / command, which cannot be combined with an expert yet. Remove it first; attachments and text stay.', newExpertBlocked_quote: 'The draft has quoted text (Quote), which cannot be combined with an expert yet. Remove the quote first; attachments and text stay.', newExpertChanged: 'Expert revision or draft changed; choose again.', newExpertOldSession: 'This Session has retired Expert state or it cannot be verified. Start a new ordinary Session, then use + Expert.', newExpertSendAborted: 'Send cancelled; your draft and attachments are kept.', newExpertSendInvalid: 'The expert reference is invalid and nothing was sent; your draft and attachments are kept. Choose an expert again.', newExpertSendChanged: 'The expert revision changed or was deleted and nothing was sent; your draft and attachments are kept. Choose an expert again.', newExpertSendUnavailable: 'The expert could not be confirmed available and nothing was sent; your draft and attachments are kept. Try again later or choose an expert again.', newExpertRisk: 'Applies only to this message. The expert revision is checked again before sending; a failed check keeps the draft and attachments and sends nothing. If the expert becomes unavailable or cannot be injected only after the message was accepted, the model request is denied: the message and attachments stay in the session history without running, and they are not sent as the ordinary assistant. With the plugin entirely absent, an unavailable / command may still be sent as ordinary text.', expertRejectedTitle: 'The previous expert message was not executed', expertRejectedBody: 'Its text and attachments remain in the session history, but the model did not run and it was not sent as the ordinary assistant. Check the expert, choose again, and send.', expertRejected_legacy: 'The retired expert command was used.', expertRejected_malformed: 'The expert command in the message is malformed.', expertRejected_ambiguous: 'The message carries more than one expert command.', expertRejected_unavailable: 'The expert is no longer available, its revision changed, or another entry shadows it.', 'expertRejected_not-injected': 'This session cannot inject expert instructions.', expertRejectedDismiss: 'Dismiss', creationIntro: 'Describe the expert you need. A separate DSH Agent session, which may remain in session history, sends your description to the selected model provider; this may use tokens and incur charges. Do not include credentials or sensitive data. Generation only previews a draft; it does not automatically save, authorize or publish. After you confirm local save, the expert may be invoked one message at a time in a desktop session.',
        creationDescription: 'Expert description', creationDescriptionTooLarge: 'The description exceeds 4096 bytes. Shorten it before generating; your current text is preserved.', creationGenerate: 'Generate draft', creationGenerating: 'Generating…', creationPreview: 'Generated preview (editable)', creationJson: 'Metadata JSON', creationMarkdown: 'Role Markdown',
        creationSave: 'Confirm local save', creationEdit: 'View / edit', creationEditSave: 'Save changes', creationInvalid: '{count} local expert entries are incomplete or damaged. Review them manually; other entries remain visible.', creationSaved: 'Saved locally; available for one-message desktop invocation, not published to Server.', creationEmpty: 'No experts created through this entry yet.', creationList: 'New local experts', creationRetry: 'Generation failed. Your description remains; review it before explicitly trying again.',
        creationModel: 'Generation model', creationModelLoading: 'Loading available models…', creationModelRetry: 'Retry model list', creationModelUnavailable: 'Cannot read the available DSH models. Check the model configuration, then retry the model list. Your description is preserved.', creationModelEmpty: 'This DSH has no models available for generation. Configure and enable a model, then retry the model list. Your description is preserved.', creationModelSelected: 'This request will use: {model}', creationModelOptionUnavailable: 'unavailable', creationModelPartial: 'Some model providers could not be read: {providers}. Only successfully loaded models are listed.',
        creationTechnicalDetails: 'Technical details', creationError_invalid_request: 'The generation request was rejected. Review the description, input length and selected model capabilities, then retry explicitly.',
        creationError_invalid_draft: 'The model responded, but its expert metadata JSON or fields failed validation. Review the technical details and try again explicitly, or switch models if the problem persists.',
        creationError_invalid_response: 'The model did not return a complete, valid expert draft. Try again explicitly, or switch models if the problem persists.', creationError_model_unavailable: 'The selected model is no longer available. Choose an available model before generating.',
        creationError_payload_too_large: 'The description or model response exceeded a size limit. Shorten the description or try another model.', creationError_timeout: 'Generation timed out and the task has ended. Try again later or choose a more responsive model.',
        creationError_cancelled: 'Generation stopped without a saveable draft. Review the description before generating again.', creationError_outcome_unknown: 'The original generation outcome is unknown. Do not start another task; query the original request first, then stop tracking it if needed.',
        creationError_request_in_flight: 'Too many generation tasks are active. Wait for existing tasks to finish instead of submitting repeatedly.', creationError_idempotency_conflict: 'The original request ID belongs to different content. Refresh and review the original task; do not overwrite or resend it blindly.',
        creationError_method_not_supported: 'This DSH environment does not support expert generation. Check Connector and DSH versions and model services.', creationError_generation_failed: 'An unclassified model or generation error occurred. Check the selected model and try again later; copy the technical details if the problem persists.',
        creationError_status_unavailable: 'The original task status cannot be read. Automatic checks are paused; use Check generation again and do not start another task.',
        creationExistingSessionUnknown: 'The original request already has a DSH Session, so its result cannot be recovered here. Review that Session history manually and do not start another task. You can then explicitly stop tracking; this does not cancel the model-side task.',
        creationDiscard: 'Replace your unsaved expert preview and avatar draft?', creationStatusPending: 'Generation status is unconfirmed. Keep the original request and query again; do not start a new one.', creationCheckAgain: 'Check generation again', creationAbandon: 'Stop tracking original request (it may keep running)', creationAbandonConfirm: 'The original generation may still run and incur charges. A new generation may charge again. Stop tracking?',
        expertSessionWarning: 'Historical expert state may still affect later ordinary sends. A wholly absent plugin or half-loaded browser Client may misroute messages; later messages may be lost after role withdrawal. Do not send here; start a new session for the standard assistant. Review old requests in the recovery area below instead of blindly resending.',
        expertStatusUnavailable: 'Cannot verify this session’s expert state. A wholly absent plugin or half-loaded browser Client may misroute messages; later messages may be lost after role withdrawal. Do not send here; start a new session for the standard assistant, and review old requests below.',
        expertUncertainBackup: 'An unreadable request backup exists. Further expert sends are blocked; inspect manually.', expertFrozenBackup: 'Original request {id} is unconfirmed. Do not resend blindly. Copy the original text below and verify manually before resending; there is no automatic recovery.', expertReconcile: 'Reconcile', expertReconciling: 'Checking…', expertRecoveryTitle: 'Legacy Expert request backups (review only)', expertStatusChecking: 'Checking legacy Expert status. Do not send in an old session yet; start a new session for the standard assistant.', expertBackupLabel: 'Original plain-text backup {id}',
        expertReconcilePending: 'Original request remains uncertain ({status}); do not resend.', expertReconcileAccepted: 'Host confirmed admission. Check whether the draft remains before choosing any next action.',
        legacyExpertRetired: 'The old Expert command is retired. Review the original draft; start a new ordinary Session, then use + Expert to choose a local expert.', legacyExpertAttachments: 'The old Expert command is retired; a draft with attachments is not sent as an ordinary message.',
      },
    };

    const CSS = `
      .dsc-root{--dsc-brand:#4B5563;--dsc-brand-soft:#E8EDF2;--dsc-on-brand:#FFFFFF;height:100%;min-height:0;overflow:auto;background:var(--dsw-alias-bg-base);color:var(--dsw-alias-label-primary);font:13px/1.5 Inter,-apple-system,BlinkMacSystemFont,"Segoe UI","PingFang SC",sans-serif}
      .dsc-root[data-theme="dark"]{--dsc-brand:#F4F6F8;--dsc-brand-soft:#353B43;--dsc-on-brand:#171A1F}
      .dsc-root *{box-sizing:border-box}.dsc-root button,.dsc-root input,.dsc-root select{font:inherit}.dsc-wrap{width:min(780px,100%);margin:0 auto;padding:36px 28px 48px}
      .dsc-brand{display:flex;align-items:center;gap:12px;margin-bottom:28px}.dsc-logo{width:40px;height:40px;border-radius:12px;display:grid;place-items:center;color:var(--dsc-brand);background:var(--dsc-brand-soft)}
      .dsc-title{font-size:20px;font-weight:720;letter-spacing:-.3px}.dsc-sub{color:var(--dsw-alias-label-secondary);font-size:12px;margin-top:2px}
      .dsc-card{border:1px solid var(--dsw-alias-border-l1);border-radius:16px;background:var(--dsw-alias-bg-layer-1);padding:22px;box-shadow:0 10px 30px color-mix(in srgb,var(--dsw-alias-label-primary) 5%,transparent)}
      .dsc-card+.dsc-card{margin-top:14px}.dsc-heading{font-size:16px;font-weight:680;margin:0 0 6px}.dsc-copy{color:var(--dsw-alias-label-secondary);font-size:12px;margin:0 0 18px}
      .dsc-field{margin-bottom:16px}.dsc-field label{display:block;font-size:11px;font-weight:650;margin-bottom:6px}.dsc-input{width:100%;height:40px;padding:0 12px;border-radius:10px;border:1px solid var(--dsw-alias-border-l1);outline:0;background:var(--dsw-alias-bg-base);color:var(--dsw-alias-label-primary)}
      .dsc-input:focus{border-color:var(--dsc-brand)}.dsc-button{min-height:38px;border-radius:10px;border:1px solid var(--dsw-alias-border-l1);padding:8px 15px;background:var(--dsw-alias-bg-layer-1);color:var(--dsw-alias-label-primary);cursor:pointer;font-weight:620}
      .dsc-button:hover{border-color:var(--dsc-brand)}.dsc-button:disabled{opacity:.45;cursor:not-allowed}.dsc-primary{background:var(--dsc-brand);border-color:var(--dsc-brand);color:var(--dsc-on-brand)}
      .dsc-actions{display:flex;justify-content:flex-end;gap:9px;margin-top:20px}.dsc-badge{display:inline-flex;align-items:center;gap:6px;border-radius:8px;padding:4px 9px;font-size:11px;background:var(--dsw-alias-bg-layer-2);color:var(--dsw-alias-label-secondary)}
      .dsc-badge:before{content:"";width:6px;height:6px;border-radius:50%;background:currentColor}.dsc-online{color:var(--dsw-alias-state-success-primary)}.dsc-offline{color:var(--dsw-alias-state-warn-primary)}
      .dsc-row{display:flex;justify-content:space-between;gap:20px;padding:10px 0;border-bottom:1px solid var(--dsw-alias-border-l1)}.dsc-row:last-child{border-bottom:0}.dsc-row>span:first-child{color:var(--dsw-alias-label-secondary)}
      .dsc-value{font-family:"SFMono-Regular",Consolas,monospace;font-size:11px;text-align:right;overflow-wrap:anywhere}.dsc-section{font-size:11px;font-weight:700;text-transform:uppercase;letter-spacing:.5px;color:var(--dsw-alias-label-secondary);margin:20px 0 9px}
      .dsc-check{display:flex;gap:10px;align-items:flex-start;padding:11px 0;border-bottom:1px solid var(--dsw-alias-border-l1);cursor:pointer}.dsc-check:last-child{border-bottom:0}.dsc-check input{margin-top:3px;accent-color:var(--dsc-brand)}
      .dsc-check-title{font-weight:620}.dsc-check-copy{font-size:11px;color:var(--dsw-alias-label-secondary);overflow-wrap:anywhere}.dsc-scopes{display:grid;grid-template-columns:repeat(3,1fr);gap:10px}.dsc-scopes .dsc-check{border:1px solid var(--dsw-alias-border-l1);border-radius:10px;padding:10px}
      .dsc-copy.dsc-pairing-hint{margin:-2px 0 10px}.dsc-pairing-levels{grid-template-columns:repeat(2,minmax(0,1fr))}.dsc-pairing-levels .dsc-check.dsc-on{border-color:var(--dsc-brand);background:var(--dsc-brand-soft)}
      .dsc-grant-section-head{display:flex;align-items:center;justify-content:space-between;gap:12px;margin:18px 0 9px}.dsc-grant-section-head .dsc-section{display:flex;align-items:center;gap:8px;margin:0}
      .dsc-grant-count{display:inline-flex;align-items:center;min-height:21px;padding:2px 7px;border-radius:7px;background:var(--dsc-brand-soft);color:var(--dsc-brand);font-size:10px;font-weight:700;letter-spacing:0;text-transform:none}
      .dsc-select-all{display:inline-flex;align-items:center;gap:7px;min-height:30px;padding:4px 8px;border-radius:8px;color:var(--dsc-brand);font-size:11px;font-weight:650;cursor:pointer}.dsc-select-all:hover{background:var(--dsc-brand-soft)}.dsc-select-all input{margin:0;accent-color:var(--dsc-brand)}
      .dsc-grant-tools{display:flex;align-items:center;gap:9px;margin-bottom:9px}.dsc-grant-search{flex:1;min-width:0;height:38px;font-size:12px}
      .dsc-selected-only{flex:0 0 auto;min-height:38px;padding:8px 11px;border:1px solid var(--dsw-alias-border-l1);border-radius:10px;background:var(--dsw-alias-bg-layer-1);color:var(--dsw-alias-label-secondary);cursor:pointer;font-size:11px;font-weight:620;white-space:nowrap}.dsc-selected-only:hover{border-color:var(--dsc-brand);color:var(--dsc-brand)}.dsc-selected-only.dsc-on{border-color:var(--dsc-brand);background:var(--dsc-brand-soft);color:var(--dsc-brand)}
      .dsc-grant-workspace-list{max-height:326px;overflow-y:auto;overscroll-behavior:contain;scrollbar-gutter:stable;border:1px solid var(--dsw-alias-border-l1);border-radius:12px;background:var(--dsw-alias-bg-base)}
      .dsc-grant-workspace{min-height:64px;padding:11px 12px;background:transparent}.dsc-grant-workspace:hover{background:var(--dsw-alias-bg-layer-2)}.dsc-grant-workspace.dsc-on{background:var(--dsc-brand-soft)}.dsc-grant-workspace>div{flex:1;min-width:0}.dsc-grant-workspace .dsc-check-copy{white-space:nowrap;overflow:hidden;text-overflow:ellipsis}.dsc-grant-selected{flex:0 0 auto;margin-left:auto;color:var(--dsc-brand);font-size:10px;font-weight:650}
      .dsc-grant-list-foot{display:flex;align-items:center;justify-content:space-between;gap:12px;padding:8px 2px 0;color:var(--dsw-alias-label-secondary);font-size:10px;line-height:1.5}.dsc-grant-list-foot>span:last-child{text-align:right}
      .dsc-grant-empty{padding:28px 16px;text-align:center;color:var(--dsw-alias-label-secondary);font-size:11px}.dsc-grant-empty .dsc-button{margin-top:10px;min-height:32px;padding:5px 11px;font-size:11px}
      .dsc-grant-validation{margin:12px 0 0}
      .dsc-grant-scopes{grid-template-columns:repeat(4,minmax(0,1fr))}.dsc-grant-scopes .dsc-check.dsc-on{border-color:var(--dsc-brand);background:var(--dsc-brand-soft);color:var(--dsc-brand)}
      .dsc-grant-save-bar{display:flex;align-items:center;justify-content:space-between;gap:14px;margin-top:16px;padding-top:14px;border-top:1px solid var(--dsw-alias-border-l1)}.dsc-grant-save-copy{color:var(--dsw-alias-label-secondary);font-size:10px;line-height:1.55}.dsc-grant-save-actions{flex:0 0 auto;display:flex;gap:8px}.dsc-grant-save-actions .dsc-button{min-height:36px;padding:7px 12px;font-size:11px}
      @media(max-width:700px){.dsc-grant-scopes{grid-template-columns:repeat(2,minmax(0,1fr))}.dsc-grant-save-bar{align-items:flex-start;flex-direction:column}.dsc-grant-save-actions{align-self:flex-end}}
      @media(max-width:480px){.dsc-grant-tools{align-items:stretch;flex-direction:column}.dsc-selected-only{align-self:flex-end}.dsc-grant-selected{display:none}.dsc-grant-list-foot{align-items:flex-start;flex-direction:column;gap:3px}.dsc-grant-list-foot>span:last-child{text-align:left}}
      .dsc-warning{padding:12px 14px;border-radius:11px;background:color-mix(in srgb,var(--dsw-alias-state-warn-primary) 10%,transparent);color:var(--dsw-alias-state-warn-primary);font-size:11px;margin-top:16px}
      .dsc-error{padding:11px 13px;border-radius:10px;background:color-mix(in srgb,var(--dsw-alias-state-error-primary) 10%,transparent);color:var(--dsw-alias-state-error-primary);margin-bottom:14px;white-space:pre-wrap;overflow-wrap:anywhere}
      .dsc-error-details{margin-top:9px;font-size:11px;white-space:normal}.dsc-error-details summary{cursor:pointer;font-weight:650}.dsc-error-details pre{margin:6px 0 0;white-space:pre-wrap;overflow-wrap:anywhere;font:10px/1.5 "SFMono-Regular",Consolas,monospace;user-select:text}
      .dsc-notice{padding:11px 13px;border-radius:10px;background:color-mix(in srgb,var(--dsw-alias-state-success-primary) 10%,transparent);color:var(--dsw-alias-state-success-primary);margin-bottom:14px}
      .dsc-pending-item{display:flex;flex-direction:column;align-items:stretch;gap:10px;padding:12px 0;border-top:1px solid var(--dsw-alias-border-l1)}.dsc-pending-detail{min-width:0}.dsc-pending-title{font-weight:650;overflow-wrap:anywhere}.dsc-pending-meta{font-size:11px;color:var(--dsw-alias-label-secondary);overflow-wrap:anywhere}.dsc-pending-actions{display:flex;flex-wrap:wrap;gap:8px;justify-content:flex-end}.dsc-pending-reason{white-space:pre-wrap;overflow-wrap:anywhere}.dsc-pending-question{margin:10px 0;padding:10px;border:1px solid var(--dsw-alias-border-l1);border-radius:10px}.dsc-pending-question label{display:block;margin:6px 0}.dsc-pending-question input[type=text]{width:100%;margin-top:6px}
      @media(max-width:600px){.dsc-pending-actions{justify-content:flex-start}}
      /* Mirror ChatView's scroll padding and centered column, including narrow and embedded layouts. */
      .dsc-session-dock-axis{box-sizing:border-box;width:100%;padding-inline:calc(var(--dsh-composer-side-clearance,16px) + 16px)}
      .dsc-session-dock{--dsc-brand:#4B5563;--dsc-brand-soft:#E8EDF2;--dsc-on-brand:#FFFFFF;box-sizing:border-box;display:grid;gap:12px;width:100%;max-width:var(--dsh-chat-content-width,920px);max-height:min(45vh,420px);overflow-y:auto;overscroll-behavior:contain;margin:0 auto 12px;padding:14px 16px;border:1px solid var(--dsw-alias-border-l1);border-radius:12px;background:var(--dsw-alias-bg-layer-1);color:var(--dsw-alias-label-primary);font:13px/1.5 Inter,-apple-system,BlinkMacSystemFont,"Segoe UI","PingFang SC",sans-serif}
      .dsc-session-dock[data-theme="dark"]{--dsc-brand:#F4F6F8;--dsc-brand-soft:#353B43;--dsc-on-brand:#171A1F}
      .dsc-session-dock *{box-sizing:border-box}.dsc-session-dock button,.dsc-session-dock input{font:inherit}.dsc-session-dock .dsc-pending-item:first-of-type{border-top:0}.dsc-session-dock .dsc-pending-reason{margin:0}.dsc-session-dock .dsc-input{height:auto;min-height:38px}.dsc-session-dock .dsc-pending-question{min-width:0;overflow-wrap:anywhere}.dsc-session-dock .dsc-pending-question legend{font-weight:650;max-width:100%}.dsc-session-dock .dsc-pending-actions{flex-wrap:wrap}
      .dsc-session-dock-heading{font-size:14px;font-weight:680}.dsc-session-dock-alert{color:var(--dsw-alias-state-warn-primary);font-size:12px}.dsc-session-dock-result{color:var(--dsw-alias-label-secondary);font-size:12px}.dsc-sr-only{position:absolute;width:1px;height:1px;padding:0;margin:-1px;overflow:hidden;clip:rect(0,0,0,0);white-space:nowrap;border:0}
      .dsc-panel-tabs{display:flex;gap:8px;margin-bottom:16px;border-bottom:1px solid var(--dsw-alias-border-l1);overflow-x:auto}.dsc-panel-tab{border:0;border-bottom:2px solid transparent;padding:9px 13px;background:transparent;color:var(--dsw-alias-label-secondary);cursor:pointer;font-weight:650;white-space:nowrap}.dsc-panel-tab.on{border-color:var(--dsc-brand);color:var(--dsc-brand)}
      .dsc-asset-controls{display:flex;align-items:center;gap:10px;flex-wrap:wrap;margin:16px 0}.dsc-asset-controls select{max-width:100%;padding:7px;border:1px solid var(--dsw-alias-border-l1);border-radius:8px;background:var(--dsw-alias-bg-layer-1);color:var(--dsw-alias-label-primary)}.dsc-asset-controls button:focus-visible,.dsc-panel-tab:focus-visible,.dsc-asset-controls select:focus-visible{outline:2px solid var(--dsc-brand);outline-offset:2px}
      .dsc-expert-grid{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:10px}.dsc-expert-wide{grid-column:1/-1}.dsc-textarea{width:100%;min-height:74px;resize:vertical;padding:9px 12px;border:1px solid var(--dsw-alias-border-l1);border-radius:10px;background:var(--dsw-alias-bg-base);color:var(--dsw-alias-label-primary);font:inherit}
      .dsc-expert-main{display:flex;align-items:flex-start;gap:10px;flex:1;min-width:0}.dsc-expert-list-avatar{display:inline-grid;place-items:center;width:40px;height:40px;flex:0 0 40px;border-radius:10px;object-fit:cover;font-size:16px}.dsc-expert-row{display:flex;align-items:flex-start;justify-content:space-between;gap:12px;padding:12px 0;border-top:1px solid var(--dsw-alias-border-l1)}.dsc-expert-row:first-child{border-top:0}.dsc-expert-row>.dsc-button{flex:0 0 auto;min-width:104px;white-space:nowrap}.dsc-expert-meta{flex:1;min-width:0}.dsc-expert-name{font-weight:680;overflow-wrap:anywhere}.dsc-expert-copy{font-size:11px;color:var(--dsw-alias-label-secondary);overflow-wrap:anywhere}.dsc-expert-ref{font:10px/1.5 "SFMono-Regular",Consolas,monospace;color:var(--dsw-alias-label-secondary);overflow-wrap:anywhere}.dsc-expert-buttons{display:flex;gap:7px;flex-wrap:wrap;justify-content:flex-end}.dsc-expert-avatar{display:inline-grid;place-items:center;width:30px;height:30px;flex:0 0 30px;border-radius:10px;background:var(--dsc-brand-soft);color:var(--dsc-brand);font-size:14px}
      .dsc-expert-picker{display:inline-flex;align-items:center;gap:6px;flex-wrap:wrap;max-width:min(100%,520px);font:11px/1.45 Inter,-apple-system,BlinkMacSystemFont,"Segoe UI","PingFang SC",sans-serif;color:var(--dsw-alias-label-secondary)}.dsc-expert-picker select,.dsc-expert-picker button{font:inherit;color:var(--dsw-alias-label-primary);background:var(--dsw-alias-bg-layer-1);border:1px solid var(--dsw-alias-border-l1);border-radius:8px;padding:4px 7px}.dsc-expert-picker small{font-size:10px;overflow-wrap:anywhere}.dsc-expert-picker textarea{width:100%;min-height:44px;resize:vertical;color:var(--dsw-alias-label-primary);background:var(--dsw-alias-bg-layer-1);border:1px solid var(--dsw-alias-border-l1);border-radius:8px}
      .dsc-generated-expert-reference{position:relative;display:inline-flex;align-items:center;gap:4px;max-width:100%}.dsc-generated-expert-visual,.dsc-generated-expert-state{user-select:none}.dsc-generated-expert-state{font-size:.85em;opacity:.72}.dsc-generated-expert-copy-source{position:absolute;width:1px;height:1px;overflow:hidden;clip-path:inset(50%);white-space:nowrap;user-select:text}
      .dsc-reference-chip{display:inline;max-width:100%;margin:0 2px;color:var(--dsw-alias-state-business-primary);font-weight:500;white-space:inherit;overflow-wrap:anywhere;text-align:inherit}.dsc-reference-icon{width:1em;height:1em;margin-right:4px;vertical-align:-.125em}
      .dsc-generated-quick-pick{display:inline-flex;flex:none;align-items:center;gap:7px;flex-wrap:nowrap;font:13px/1.4 Inter,-apple-system,BlinkMacSystemFont,"Segoe UI","PingFang SC",sans-serif;color:var(--dsw-alias-label-secondary)}.dsc-generated-quick-pick button,.dsc-generated-quick-pick select{font:inherit;font-weight:500;min-height:28px;white-space:nowrap;color:var(--dsw-alias-label-primary);background:var(--dsw-alias-bg-layer-1);border:1px solid var(--dsw-alias-border-l1);border-radius:8px;padding:3px 10px}.dsc-generated-quick-pick button:focus-visible,.dsc-generated-quick-pick select:focus-visible{outline:2px solid var(--dsw-alias-label-primary);outline-offset:2px}
       .dsc-generated-dialog{box-sizing:border-box;width:min(520px,calc(100vw - 32px));max-height:min(70dvh,620px);overflow:auto;padding:20px;border:1px solid var(--dsw-alias-border-l1);border-radius:16px;background:var(--dsw-alias-bg-layer-1);color:var(--dsw-alias-label-primary);box-shadow:0 12px 40px color-mix(in srgb,var(--dsw-alias-label-primary) 16%,transparent);font:13px/1.5 Inter,-apple-system,BlinkMacSystemFont,"Segoe UI","PingFang SC",sans-serif}.dsc-generated-dialog::backdrop{background:color-mix(in srgb,var(--dsw-alias-label-primary) 35%,transparent)}.dsc-generated-dialog h2{margin:0 0 6px;font-size:17px}.dsc-generated-dialog-copy{margin:0 0 15px;color:var(--dsw-alias-label-secondary);font-size:12px}.dsc-generated-dialog input[type=search]{box-sizing:border-box;width:100%;min-height:38px;padding:8px 10px;border:1px solid var(--dsw-alias-border-l1);border-radius:8px;background:var(--dsw-alias-bg-base);color:var(--dsw-alias-label-primary);font:inherit}.dsc-generated-dialog-list{display:grid;gap:6px;max-height:42dvh;overflow-y:auto;margin:12px 0}.dsc-generated-dialog .dsc-generated-dialog-item{display:flex;align-items:center;gap:10px;width:100%;min-height:64px;padding:10px 12px;text-align:left;white-space:normal;overflow-wrap:anywhere;cursor:pointer}.dsc-generated-dialog-avatar{display:inline-grid;place-items:center;width:40px;height:40px;flex:0 0 40px;border-radius:10px;object-fit:cover;font-size:16px}.dsc-generated-dialog-text{display:grid;gap:2px;flex:1;min-width:0}.dsc-generated-dialog-text strong{color:var(--dsw-alias-label-primary);overflow-wrap:anywhere}.dsc-generated-dialog-text>span{display:-webkit-box;overflow:hidden;-webkit-box-orient:vertical;-webkit-line-clamp:2}.dsc-generated-dialog-check{flex:0 0 auto;font-size:15px!important;font-weight:700;color:var(--dsw-alias-label-primary)!important}.dsc-generated-dialog-item span{font-size:11px;color:var(--dsw-alias-label-secondary)}.dsc-generated-dialog-item[aria-pressed=true]{background:var(--dsw-alias-bg-layer-2);border-color:var(--dsw-alias-label-primary)}.dsc-generated-dialog-actions{display:flex;justify-content:flex-end;gap:8px;flex-wrap:wrap}.dsc-generated-dialog button:focus-visible,.dsc-generated-dialog input:focus-visible{outline:2px solid var(--dsw-alias-label-primary);outline-offset:2px}
       .dsc-creation-avatar{margin:0 0 16px;padding:14px;border:1px solid var(--dsw-alias-border-l1);border-radius:12px;background:var(--dsw-alias-bg-base)}.dsc-creation-avatar-main{display:flex;align-items:center;gap:14px;min-width:0}.dsc-creation-avatar-image{width:96px;height:96px;flex:0 0 96px;border-radius:20px;object-fit:cover}.dsc-creation-avatar-copy{display:grid;gap:4px;min-width:0;flex:1;overflow-wrap:anywhere}.dsc-creation-avatar-copy>span{color:var(--dsw-alias-label-secondary);font-size:12px}.dsc-creation-avatar-state{font-size:11px!important}.dsc-creation-avatar-small{display:grid;justify-items:center;gap:4px;flex:0 0 56px;color:var(--dsw-alias-label-secondary);font-size:10px}.dsc-creation-avatar-small-image{width:40px;height:40px;border-radius:10px;object-fit:cover}.dsc-creation-avatar .dsc-copy{margin:10px 0 0}.dsc-creation-avatar .dsc-actions{margin-top:10px}@media(max-width:480px){.dsc-creation-avatar-main{align-items:flex-start;flex-wrap:wrap}.dsc-creation-avatar-copy{flex-basis:calc(100% - 110px)}.dsc-creation-avatar-small{display:none}}
       .dsc-avatar-dialog{box-sizing:border-box;width:min(720px,calc(100vw - 32px));max-height:min(86dvh,760px);overflow:auto;padding:20px;border:1px solid var(--dsw-alias-border-l1);border-radius:16px;background:var(--dsw-alias-bg-layer-1);color:var(--dsw-alias-label-primary);box-shadow:0 12px 40px color-mix(in srgb,var(--dsw-alias-label-primary) 16%,transparent);font:13px/1.5 Inter,-apple-system,BlinkMacSystemFont,"Segoe UI","PingFang SC",sans-serif}.dsc-avatar-dialog::backdrop{background:color-mix(in srgb,var(--dsw-alias-label-primary) 35%,transparent)}.dsc-avatar-dialog h2{margin:0 0 14px;font-size:18px}.dsc-avatar-dialog button{font:inherit;color:var(--dsw-alias-label-primary);background:var(--dsw-alias-bg-base);border:1px solid var(--dsw-alias-border-l1);border-radius:9px;cursor:pointer}.dsc-avatar-dialog button:disabled{cursor:not-allowed;opacity:.48}.dsc-avatar-dialog button:focus-visible{outline:2px solid var(--dsw-alias-label-primary);outline-offset:2px}.dsc-avatar-sources,.dsc-avatar-filters{display:flex;gap:6px;flex-wrap:wrap;margin-bottom:10px}.dsc-avatar-sources button,.dsc-avatar-filters button{min-height:30px;padding:4px 11px}.dsc-avatar-source-active,.dsc-avatar-sources button[aria-pressed=true],.dsc-avatar-filters button[aria-pressed=true]{background:var(--dsw-alias-bg-layer-2);border-color:var(--dsw-alias-label-primary)}.dsc-avatar-preview{display:flex;align-items:center;gap:14px;min-height:112px;margin:12px 0;padding:12px;border:1px solid var(--dsw-alias-border-l1);border-radius:12px;background:var(--dsw-alias-bg-base)}.dsc-avatar-preview-image{width:88px;height:88px;flex:0 0 88px;border-radius:18px;object-fit:cover}.dsc-avatar-default{display:inline-grid;place-items:center;overflow:hidden;font-weight:680;user-select:none}.dsc-avatar-preview-copy{display:grid;gap:5px;min-width:0;overflow-wrap:anywhere}.dsc-avatar-preview-copy span{color:var(--dsw-alias-label-secondary);font-size:12px}.dsc-avatar-grid{display:grid;grid-template-columns:repeat(6,minmax(0,1fr));gap:8px;max-height:42dvh;overflow-y:auto;padding:2px}.dsc-avatar-choice{display:grid;place-items:center;gap:5px;min-width:0;padding:7px 4px}.dsc-avatar-choice[aria-pressed=true]{border-color:var(--dsw-alias-label-primary);background:var(--dsw-alias-bg-layer-2);box-shadow:0 0 0 1px var(--dsw-alias-label-primary)}.dsc-avatar-choice-image{width:64px;max-width:100%;height:64px;border-radius:14px;object-fit:cover;font-size:20px}.dsc-avatar-choice>span{max-width:100%;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-size:11px}.dsc-avatar-note{margin:12px 0 0;color:var(--dsw-alias-label-secondary);font-size:11px}.dsc-avatar-actions{display:flex;justify-content:flex-end;gap:8px;flex-wrap:wrap;margin-top:16px}.dsc-avatar-actions .dsc-button{white-space:nowrap}@media(max-width:600px){.dsc-avatar-grid{grid-template-columns:repeat(4,minmax(0,1fr))}.dsc-avatar-choice-image{width:56px;height:56px}.dsc-avatar-preview-image{width:72px;height:72px;flex-basis:72px}}@media(max-width:390px){.dsc-avatar-grid{grid-template-columns:repeat(3,minmax(0,1fr))}.dsc-avatar-actions{justify-content:stretch}.dsc-avatar-actions .dsc-button{flex:1}}
       @media(max-width:420px){.dsc-generated-dialog-actions{flex-direction:column;align-items:stretch}.dsc-generated-dialog-actions .dsc-button{width:100%;white-space:normal}}
       .dsc-expert-recovery{width:min(100%,920px);max-height:min(40vh,420px);overflow:auto;overscroll-behavior:contain;margin:0 auto 12px;padding:12px 16px;border:1px solid var(--dsw-alias-border-l1);border-radius:12px;background:var(--dsw-alias-bg-layer-1);color:var(--dsw-alias-label-primary);font:12px/1.5 Inter,-apple-system,BlinkMacSystemFont,"Segoe UI","PingFang SC",sans-serif;overflow-wrap:anywhere}.dsc-expert-recovery-item{min-width:0;border-top:1px solid var(--dsw-alias-border-l1);padding:10px 0}.dsc-expert-recovery-item p{margin:5px 0}.dsc-expert-recovery textarea{display:block;width:100%;min-height:70px;resize:vertical;margin-top:8px;color:var(--dsw-alias-label-primary);background:var(--dsw-alias-bg-base);border:1px solid var(--dsw-alias-border-l1);border-radius:8px}.dsc-expert-recovery button{padding:5px 9px;border:1px solid var(--dsw-alias-border-l1);border-radius:8px;background:var(--dsw-alias-bg-layer-1);color:var(--dsw-alias-label-primary)}.dsc-expert-recovery button:focus-visible{outline:2px solid var(--dsw-alias-label-primary);outline-offset:2px}
       .dsc-expert-rejected{display:flex;align-items:flex-start;justify-content:space-between;gap:12px;width:min(100%,920px);margin:0 auto 12px;padding:12px 16px;border:1px solid var(--dsw-alias-border-l1);border-radius:12px;background:var(--dsw-alias-bg-layer-1);color:var(--dsw-alias-label-primary);font:12px/1.5 Inter,-apple-system,BlinkMacSystemFont,"Segoe UI","PingFang SC",sans-serif;overflow-wrap:anywhere}.dsc-expert-rejected-copy{min-width:0}.dsc-expert-rejected-copy p{margin:5px 0 0}.dsc-expert-rejected .dsc-button{flex:0 0 auto;white-space:nowrap}
        .dsc-expert-warning{box-sizing:border-box;width:100%;max-width:var(--dsh-chat-content-width,920px);margin:0 auto 12px;padding:10px 16px;border:1px solid color-mix(in srgb,var(--dsw-alias-state-warn-primary) 35%,transparent);border-radius:12px;background:color-mix(in srgb,var(--dsw-alias-state-warn-primary) 10%,transparent);color:var(--dsw-alias-state-warn-primary);font:12px/1.5 Inter,-apple-system,BlinkMacSystemFont,"Segoe UI","PingFang SC",sans-serif;overflow-wrap:anywhere}
      @media(max-width:600px){.dsc-expert-grid{grid-template-columns:1fr}.dsc-expert-wide{grid-column:auto}.dsc-expert-row{flex-direction:column}.dsc-expert-row>.dsc-expert-meta{width:100%}.dsc-expert-row>.dsc-button{align-self:flex-end}}
      .dsc-foot{text-align:center;color:var(--dsw-alias-label-secondary);font-size:11px;margin-top:18px}.dsc-empty{color:var(--dsw-alias-label-secondary);padding:14px 0}
      @media(max-width:600px){.dsc-wrap{padding:22px 14px}.dsc-card{padding:17px}.dsc-scopes{grid-template-columns:1fr}.dsc-row{flex-direction:column;gap:3px}.dsc-value{text-align:left}}
    `;

    interface IconProps {
      readonly size?: number;
    }

    function Icon({ size = 22 }: IconProps): ReactTypes.ReactElement {
      return h('svg', { width: size, height: size, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', strokeWidth: 1.8, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': true },
        h('rect', { x: 3, y: 4, width: 18, height: 13, rx: 2 }), h('path', { d: 'M8 21h8M12 17v4M7 9l2 2-2 2M11 13h5' }));
    }

    /** Display-only session reference, kept local instead of importing another Client package. */
    function ExpertReferenceChip({ label, title }: { readonly label: string; readonly title: string }): ReactTypes.ReactElement {
      return h('span', { className: 'dsc-reference-chip', 'data-ref-chip': 'session', title },
        h('svg', { width: 16, height: 16, className: 'dsc-reference-icon', viewBox: '0 0 16 16', fill: 'none',
          'aria-hidden': true, strokeWidth: 1 },
          h('path', { vectorEffect: 'non-scaling-stroke', d: 'M5 6.75H11', stroke: 'currentColor' }),
          h('path', { vectorEffect: 'non-scaling-stroke', d: 'M5 9H8', stroke: 'currentColor' }),
          h('path', { vectorEffect: 'non-scaling-stroke',
            d: 'M2.37067 11.2497C1.5872 9.89252 1.32042 8.29798 1.61945 6.7597C1.91847 5.22141 2.76317 3.84293 3.99801 2.87809C5.23285 1.91325 6.7747 1.427 8.33964 1.50888C9.90458 1.59076 11.3873 2.23526 12.5147 3.32369C13.6422 4.41232 14.3384 5.8717 14.4751 7.43304C14.6118 8.99438 14.1797 10.5525 13.2585 11.8205C12.3372 13.0885 10.9889 13.9809 9.4617 14.3334C8.18666 14.6277 6.8587 14.529 5.64964 14.0601C5.17095 13.8745 4.76937 13.4929 4.26509 13.3963C3.67389 13.2832 2.95232 13.5595 2.0377 14.3334',
            stroke: 'currentColor' })),
        label);
    }

    type ButtonProps = ReactTypes.ButtonHTMLAttributes<HTMLButtonElement> & {
      readonly primary?: boolean; readonly buttonRef?: ReactTypes.Ref<HTMLButtonElement>;
    };

    function Button({ children, primary = false, buttonRef, ...props }: ButtonProps): ReactTypes.ReactElement {
      return h('button', { ref: buttonRef, type: 'button', className: `dsc-button ${primary ? 'dsc-primary' : ''}`, ...props }, children);
    }

    type FieldProps = ReactTypes.InputHTMLAttributes<HTMLInputElement> & { readonly label: string };

    function Field({ label, ...props }: FieldProps): ReactTypes.ReactElement {
      return h('div', { className: 'dsc-field' }, h('label', { htmlFor: props.id }, label), h('input', { className: 'dsc-input', ...props }));
    }

    async function call<T = unknown>(ctx: ClientContext, endpoint: string, payload?: unknown): Promise<T> {
      const result = await ctx.connection.rpc.call('/dsh-connect', endpoint, payload, AbortSignal.timeout(20_000));
      if (!result.ok) {
        throw Object.assign(new Error(result.error.message), { code: result.error.code });
      }
      return result.value as T;
    }

    /** A per-session projection of the same Connector pending map as the phone and main panel. */
    function SessionApprovalDock({ ctx, t, sessionId, colorScheme }: ConnectorProps & {
      readonly sessionId: string; readonly colorScheme: ColorScheme;
    }): ReactTypes.ReactElement | null {
      const activeSession = useRef(sessionId);
      activeSession.current = sessionId;
      const inflightDecision = useRef<string | null>(null);
      const accessDenied = useRef(false);
      const mounted = useRef(true);
      const snapshotRef = useRef<{ sessionId: string; items: readonly PendingDesktopInteraction[] }>({ sessionId: '', items: [] });
      const announcedIds = useRef(new Set<string>());
      const [announcement, setAnnouncement] = useState('');
      const lockedIds = useRef(new Set<string>());
      const uncertainIds = useRef(new Set<string>());
      const [snapshot, setSnapshot] = useState(snapshotRef.current);
      const [draft, setDraft] = useState<Record<string, { selected: string[]; custom: string }>>({});
      const [busy, setBusy] = useState<{ sessionId: string; id: string } | null>(null);
      const [uncertain, setUncertain] = useState<{ sessionId: string; ids: readonly string[] }>({ sessionId: '', ids: [] });
      const [feedback, setFeedback] = useState<{ sessionId: string; items: readonly { id: string; text: string; until: number }[] }>({ sessionId: '', items: [] });
      const [fetchError, setFetchError] = useState<{ sessionId: string; text: string } | null>(null);
      const [clock, setClock] = useState(Date.now());
      const currentItems = snapshot.sessionId === sessionId ? snapshot.items : [];
      const currentFeedback = feedback.sessionId === sessionId ? feedback.items.filter((item) => item.until > clock) : [];
      const currentUncertain = uncertain.sessionId === sessionId ? uncertain.ids : [];

      const showResult = (id: string, text: string, until = Date.now() + 6_000): void => {
        if (!mounted.current || activeSession.current !== sessionId) return;
        setFeedback((current) => ({ sessionId, items: [
          ...(current.sessionId === sessionId ? current.items.filter((item) => item.id !== id && item.until > Date.now()) : []),
          { id, text, until },
        ] }));
      };
      const removePending = (id: string): void => {
        lockedIds.current.add(id);
        const updated = { sessionId, items: snapshotRef.current.sessionId === sessionId
          ? snapshotRef.current.items.filter((item) => item.interactionId !== id) : [] };
        snapshotRef.current = updated;
        if (activeSession.current === sessionId) setSnapshot(updated);
      };
      useEffect(() => {
        mounted.current = true;
        accessDenied.current = false;
        let active = true;
        let generation = 0;
        let polling = false;
        lockedIds.current.clear();
        uncertainIds.current.clear();
        announcedIds.current.clear();
        const load = async (): Promise<void> => {
          if (polling || accessDenied.current) return;
          polling = true;
          const request = ++generation;
          try {
            const all = await call<PendingDesktopInteraction[]>(ctx, 'interaction.pending');
            if (!active || request !== generation || activeSession.current !== sessionId) return;
            const items = all.filter((item) => item.sessionId === sessionId && !lockedIds.current.has(item.interactionId));
            const arrived = items.filter((item) => !announcedIds.current.has(item.interactionId));
            for (const item of arrived) announcedIds.current.add(item.interactionId);
            if (arrived.length > 0) setAnnouncement(t('pendingArrived').replace('{count}', String(arrived.length)));
            else setAnnouncement('');
            const previous = snapshotRef.current;
            if (previous.sessionId === sessionId) {
              for (const item of previous.items) {
                if (!items.some((candidate) => candidate.interactionId === item.interactionId)
                  && !lockedIds.current.has(item.interactionId)
                  && !uncertainIds.current.has(item.interactionId)) {
                  showResult(item.interactionId, Date.parse(item.expiresAt) <= Date.now()
                    ? t('pendingExpired') : t('handledElsewhere'));
                }
              }
            }
            const updated = { sessionId, items };
            snapshotRef.current = updated;
            setSnapshot(updated);
            setFetchError(null);
          } catch (reason) {
            if (active && request === generation && activeSession.current === sessionId) {
              const code = typeof reason === 'object' && reason !== null && 'code' in reason ? String(reason.code) : '';
              if (code === 'remote-access/denied' || code === 'forbidden') {
                accessDenied.current = true;
                snapshotRef.current = { sessionId, items: [] };
                setSnapshot(snapshotRef.current);
                setFeedback({ sessionId, items: [] });
                setAnnouncement('');
                setFetchError(null);
              } else {
                setFetchError({ sessionId, text: `${t('pendingLoadFailed')} ${describeError(reason)}` });
              }
            }
          } finally {
            polling = false;
          }
        };
        void load();
        const poll = setInterval(() => void load(), 2_000);
        const tick = setInterval(() => setClock(Date.now()), 1_000);
        return () => { mounted.current = false; active = false; generation += 1; clearInterval(poll); clearInterval(tick); };
      }, [ctx, sessionId, t]);

      const updateQuestion = (key: string, selected: string[], custom?: string): void => {
        setDraft((current) => ({ ...current, [key]: { selected, custom: custom ?? current[key]?.custom ?? '' } }));
      };
      const submit = async (item: PendingDesktopInteraction, decision?: 'allow-once' | 'reject', takeover = false): Promise<void> => {
        if (!mounted.current || activeSession.current !== sessionId || inflightDecision.current !== null
          || lockedIds.current.has(item.interactionId) || fetchError?.sessionId === sessionId
          || Date.parse(item.expiresAt) <= Date.now()
          || uncertainIds.current.has(item.interactionId)) return;
        inflightDecision.current = item.interactionId;
        const answers = item.questions?.map((question) => {
          const answer = draft[`${item.interactionId}:${question.id}`];
          return { id: question.id, selected: answer?.selected ?? [], ...(answer?.custom.trim() ? { custom: answer.custom.trim() } : {}) };
        });
        setBusy({ sessionId, id: item.interactionId });
        try {
          if (takeover) await call(ctx, 'interaction.takeover', { interactionId: item.interactionId });
          else await call(ctx, 'interaction.decide', {
            interactionId: item.interactionId, kind: item.kind,
            ...(item.kind === 'approval' ? { decision } : { answers }),
          });
          removePending(item.interactionId);
          showResult(item.interactionId, t(takeover ? 'takeoverStarted'
            : item.kind === 'question' ? 'questionAnswered'
              : decision === 'allow-once' ? 'decisionAllowed' : 'decisionRejected'));
        } catch (reason) {
          if (!mounted.current || activeSession.current !== sessionId) return;
          const code = typeof reason === 'object' && reason !== null && 'code' in reason ? String(reason.code) : '';
          if (code === 'remote-access/denied' || code === 'forbidden') {
            accessDenied.current = true;
            snapshotRef.current = { sessionId, items: [] };
            setSnapshot(snapshotRef.current);
            setFeedback({ sessionId, items: [] });
            setAnnouncement('');
            setFetchError(null);
          } else if (code === 'interaction_not_found' || code === 'interaction_decided' || code === 'interaction_expired') {
            removePending(item.interactionId);
            showResult(item.interactionId, t(code === 'interaction_expired' ? 'pendingExpired' : 'handledElsewhere'));
          } else {
            uncertainIds.current.add(item.interactionId);
            setUncertain((current) => ({ sessionId, ids: [...new Set([...(current.sessionId === sessionId ? current.ids : []), item.interactionId])] }));
            const deadline = Date.parse(item.expiresAt);
            showResult(item.interactionId, t('decisionUnconfirmed'),
              Math.max(Date.now(), Number.isFinite(deadline) ? deadline : Date.now()) + 6_000);
          }
        } finally {
          inflightDecision.current = null;
          if (mounted.current && activeSession.current === sessionId) setBusy(null);
        }
      };

      const visible = currentItems.length > 0 || currentFeedback.length > 0 || fetchError?.sessionId === sessionId;
      return h(React.Fragment, null,
        h('div', { className: 'dsc-sr-only', role: 'status', 'aria-live': 'polite' }, announcement),
        visible && h('div', { className: 'dsc-session-dock-axis' }, h('section', { className: 'dsc-session-dock', 'data-theme': colorScheme,
        'aria-label': t('pendingTitle'), 'data-session-id': sessionId },
      h('div', { className: 'dsc-session-dock-heading' }, t('pendingTitle')),
      fetchError?.sessionId === sessionId && h('div', { className: 'dsc-session-dock-alert', role: 'status' }, fetchError.text),
      currentItems.map((item) => {
        const seconds = Math.max(0, Math.ceil((Date.parse(item.expiresAt) - clock) / 1_000));
        const blocked = seconds === 0 || !!busy && busy.sessionId === sessionId || currentUncertain.includes(item.interactionId)
          || fetchError?.sessionId === sessionId;
        return h('div', { className: 'dsc-pending-item', key: item.interactionId,
          'aria-busy': busy?.sessionId === sessionId && busy.id === item.interactionId },
          h('div', { className: 'dsc-pending-detail' },
            h('div', { className: 'dsc-pending-title' }, item.title),
            h('div', { className: 'dsc-pending-meta' }, `${t(item.kind === 'approval' ? 'pendingApproval' : 'pendingQuestion')} · ${seconds === 0 ? t('pendingExpired') : t('pendingRemaining').replace('{seconds}', String(seconds))}`),
            item.reason && h('p', { className: 'dsc-pending-reason' }, item.reason)),
          item.kind === 'question' && item.questions?.map((question) => {
            const key = `${item.interactionId}:${question.id}`;
            const answer = draft[key] ?? { selected: [], custom: '' };
            return h('fieldset', { className: 'dsc-pending-question', key, disabled: blocked },
              h('legend', null, question.header ? `${question.header} · ${question.question}` : question.question),
              question.detail && h('p', { className: 'dsc-copy' }, question.detail),
              question.options?.map((option) => h('label', { key: option.label },
                h('input', { type: question.multiSelect ? 'checkbox' : 'radio', name: key,
                  checked: answer.selected.includes(option.label), disabled: blocked,
                  onChange: () => updateQuestion(key, question.multiSelect
                    ? answer.selected.includes(option.label)
                      ? answer.selected.filter((label) => label !== option.label)
                      : [...answer.selected, option.label]
                    : [option.label]),
                }), ` ${option.label}`, option.description && h('small', null, ` — ${option.description}`))),
              h('input', { type: 'text', className: 'dsc-input', value: answer.custom, disabled: blocked,
                maxLength: 4096, placeholder: t('questionCustom'), 'aria-label': `${question.question} — ${t('questionCustom')}`,
                onChange: (event) => updateQuestion(key, answer.selected, event.target.value) }));
          }),
          h('div', { className: 'dsc-pending-actions' },
            item.kind === 'approval'
              ? h(React.Fragment, null,
                h(Button, { disabled: blocked, onClick: () => void submit(item, 'reject') }, busy?.id === item.interactionId ? t('deciding') : t('rejectOnce')),
                h(Button, { primary: true, disabled: blocked, onClick: () => void submit(item, 'allow-once') }, busy?.id === item.interactionId ? t('deciding') : t('allowOnce')))
              : h(Button, { primary: true, disabled: blocked, onClick: () => void submit(item) }, busy?.id === item.interactionId ? t('deciding') : t('sendAnswers')),
            h(Button, { disabled: blocked, onClick: () => void submit(item, undefined, true) }, busy?.id === item.interactionId ? t('takingOver') : t('takeover'))));
      }),
      currentFeedback.map((item) => h('div', { key: item.id, className: 'dsc-session-dock-result', role: 'status' }, item.text)))));
    }

    interface ConnectorProps {
      readonly ctx: ClientContext;
      readonly t: Translate;
    }

    // Historical selected-role state notice; the live private source owns command submission.
    function ExpertSessionWarning({ ctx, t, sessionId }: ConnectorProps & { readonly sessionId: string }): ReactTypes.ReactElement | null {
      const [projection, setProjection] = useState<SessionExpertGetResult | 'unavailable' | null>(null);
      useEffect(() => {
        let active = true; let requestSeq = 0;
        const refresh = (): void => {
          const seq = ++requestSeq;
          void call<SessionExpertGetResult>(ctx, 'expert.session.get', { sessionId })
            .then((result) => { if (active && requestSeq === seq) setProjection(result); })
            .catch(() => { if (active && requestSeq === seq) setProjection('unavailable'); });
        };
        refresh();
        const timer = setInterval(refresh, 4_000);
        return () => { active = false; clearInterval(timer); };
      }, [ctx, sessionId]);
      if (!projection) return h('div', { className: 'dsc-session-dock-axis' },
        h('div', { className: 'dsc-expert-warning', role: 'status' }, t('expertStatusChecking')));
      if (projection !== 'unavailable' && projection.status === 'ready'
        && !projection.current && !projection.pending && !projection.pendingClear
        && !projection.native?.unknown && !projection.native?.required && !projection.native?.selected) return null;
      const ref = projection !== 'unavailable' && projection.status === 'ready'
        ? projection.pending ?? projection.current ?? projection.native?.selected : null;
      return h('div', { className: 'dsc-session-dock-axis' },
        h('div', { className: 'dsc-expert-warning', role: 'status' },
          `${ref ? `${ref.expertId}@${ref.version} · ` : ''}${t(projection === 'unavailable' ? 'expertStatusUnavailable' : 'expertSessionWarning')}`));
    }

    /** Reusable draft-only avatar picker. #125 mounts it into creation/editing and owns persistence. */
    function ExpertAvatarPicker({ ctx, t, displayName, defaultPreview, initialDraft, currentPreviewUrl, onApply, onCancel }: ConnectorProps & {
      readonly displayName: string;
      readonly defaultPreview: DefaultExpertAvatarPreview;
      readonly initialDraft: ExpertAvatarDraft;
      readonly currentPreviewUrl?: string;
      readonly onApply: (draft: ExpertAvatarDraft, previewUrl?: string) => void;
      readonly onCancel: () => void;
    }): ReactTypes.ReactElement {
      const [loading, setLoading] = useState(true);
      const [items, setItems] = useState<readonly BuiltinExpertAvatarItem[]>([]);
      const [unavailable, setUnavailable] = useState<readonly string[]>([]);
      const [error, setError] = useState('');
      const [dialogError, setDialogError] = useState('');
      const [filter, setFilter] = useState<'all' | 'male' | 'female'>('all');
      const [selected, setSelected] = useState<ExpertAvatarDraft | null>(initialDraft.source === 'default'
        ? { source: 'default', revision: defaultPreview.revision } : initialDraft);
      const [broken, setBroken] = useState<ReadonlySet<string>>(new Set());
      const dialogRef = useRef<HTMLDialogElement | null>(null);
      const actionRef = useRef(false);
      useEffect(() => {
        const dialog = dialogRef.current;
        try { dialog?.showModal(); } catch { setDialogError(t('avatarDialogUnavailable')); }
        return () => { if (dialog?.open) dialog.close(); };
      }, [t]);
      useEffect(() => {
        let active = true;
        void call<BuiltinExpertAvatarCatalog>(ctx, 'expert.avatar.builtin.list', {}).then((result) => {
          if (!active) return;
          setItems(result.items); setUnavailable(result.unavailable); setError('');
          setSelected((current) => {
            if (current?.source !== 'builtin') return current;
            const currentItem = result.items.find((item) => item.assetId === current.assetId);
            return currentItem?.revision === current.revision ? current : null;
          });
        }).catch(() => { if (active) setError(t('avatarLibraryUnavailable')); })
          .finally(() => { if (active) setLoading(false); });
        return () => { active = false; };
      }, [ctx, t]);
      useEffect(() => {
        if (loading) return;
        const target = dialogRef.current?.querySelector<HTMLElement>('[data-avatar-selected="true"]')
          ?? dialogRef.current?.querySelector<HTMLElement>('[data-avatar-choice]');
        target?.focus();
        target?.scrollIntoView?.({ block: 'nearest' });
      }, [loading, items, unavailable]);
      const finish = (action: () => void): void => {
        if (actionRef.current) return;
        actionRef.current = true; action();
      };
      const markBroken = (url: string): void => {
        setBroken((current) => current.has(url) ? current : new Set([...current, url]));
      };
      const image = (url: string | undefined, alt: string, className: string): ReactTypes.ReactElement => {
        if (url && !broken.has(url)) {
          return h('img', { className, src: url, alt, draggable: false, onError: () => markBroken(url) });
        }
        return h('span', {
          className: `${className} dsc-avatar-default`, role: 'img', 'aria-label': alt || t('avatarDefault'),
          style: { backgroundColor: defaultPreview.backgroundColor, color: defaultPreview.foregroundColor },
        }, defaultPreview.text);
      };
      const selectedItem = selected?.source === 'builtin'
        ? items.find((item) => item.assetId === selected.assetId && item.revision === selected.revision) : undefined;
      const previewUrl = selected?.source === 'builtin' ? selectedItem?.dataUrl ?? currentPreviewUrl
        : selected?.source === 'default' || initialDraft.source === 'default' ? undefined : currentPreviewUrl;
      const genderOf = (assetId: string): ExpertAvatarGender => assetId.endsWith('-male') ? 'male'
        : assetId.endsWith('-female') ? 'female' : 'unspecified';
      const themeOf = (assetId: string): string => assetId.split('-').slice(2, -1).join('-') || 'support';
      const themeLabel = (theme: string): string => t(`avatarTheme_${theme}`);
      const genderLabel = (gender: ExpertAvatarGender): string => t(`avatarGender_${gender}`);
      const visibleItems = items.filter((item) => filter === 'all' || item.genderPresentation === filter);
      const visibleUnavailable = unavailable.filter((assetId) => filter === 'all' || genderOf(assetId) === filter);
      const apply = (): void => {
        if (!selected) return;
        if (selected.source === 'builtin' && !selectedItem) return;
        const draft: ExpertAvatarDraft = selected.source === 'default'
          ? { source: 'default', revision: defaultPreview.revision } : selected;
        finish(() => onApply(draft, draft.source === 'builtin' ? selectedItem?.dataUrl : undefined));
      };
      return h('dialog', {
        ref: dialogRef, className: 'dsc-avatar-dialog', 'aria-labelledby': 'dsc-avatar-dialog-title',
        onClose: () => { if (!actionRef.current) onCancel(); },
        onCancel: (event: ReactTypes.SyntheticEvent) => { event.preventDefault(); finish(onCancel); },
        onClick: (event: ReactTypes.MouseEvent<HTMLDialogElement>) => {
          if (event.target === event.currentTarget) finish(onCancel);
        },
      },
        h('h2', { id: 'dsc-avatar-dialog-title' }, t('avatarPickerTitle')),
        h('div', { className: 'dsc-avatar-sources', role: 'group', 'aria-label': t('avatarSource') },
          h('button', { type: 'button', className: 'dsc-avatar-source-active', 'aria-pressed': true }, t('avatarSourceBuiltin')),
          h('button', { type: 'button', disabled: true, title: t('avatarSourceFuture') }, t('avatarSourceAi')),
          h('button', { type: 'button', disabled: true, title: t('avatarSourceFuture') }, t('avatarSourceUpload'))),
        h('div', { className: 'dsc-avatar-filters', role: 'group', 'aria-label': t('avatarGenderFilter') },
          (['all', 'male', 'female'] as const).map((value) => h('button', {
            type: 'button', key: value, 'aria-pressed': filter === value,
            onClick: () => setFilter(value),
          }, t(`avatarFilter_${value}`)))),
        h('div', { className: 'dsc-avatar-preview' },
          image(previewUrl, t('avatarPreviewAlt').replace('{name}', displayName), 'dsc-avatar-preview-image'),
          h('div', { className: 'dsc-avatar-preview-copy' },
            h('strong', null, displayName),
            h('span', null, selected ? t('avatarDraftPending') : t('avatarSelectPrompt')))),
        loading && h('p', { role: 'status' }, t('avatarLibraryLoading')),
        dialogError && h('p', { className: 'dsc-error', role: 'alert' }, dialogError),
        error && h('p', { className: 'dsc-error', role: 'alert' }, error),
        !loading && !error && h('div', { className: 'dsc-avatar-grid', role: 'group', 'aria-label': t('avatarCandidates') },
          visibleItems.map((item) => {
            const isSelected = selected?.source === 'builtin' && selected.assetId === item.assetId
              && selected.revision === item.revision;
            const label = `${themeLabel(item.theme)} · ${genderLabel(item.genderPresentation)}`;
            return h('button', {
              type: 'button', key: item.assetId, className: 'dsc-avatar-choice', 'aria-label': label,
              'aria-pressed': isSelected, 'data-avatar-choice': true, 'data-avatar-selected': isSelected,
              onClick: () => setSelected({ source: 'builtin', assetId: item.assetId, revision: item.revision }),
            }, image(item.dataUrl, '', 'dsc-avatar-choice-image'), h('span', null, themeLabel(item.theme)));
          }),
          visibleUnavailable.map((assetId) => h('button', {
            type: 'button', key: assetId, className: 'dsc-avatar-choice', disabled: true,
            'aria-label': `${themeLabel(themeOf(assetId))} · ${genderLabel(genderOf(assetId))} · ${t('avatarUnavailable')}`,
            title: t('avatarUnavailable'),
          }, image(undefined, '', 'dsc-avatar-choice-image'), h('span', null, t('avatarUnavailable'))))),
        h('p', { className: 'dsc-avatar-note' }, t('avatarDisplayOnly')),
        h('div', { className: 'dsc-avatar-actions' },
          h(Button, { onClick: () => finish(() => onApply({ source: 'default', revision: defaultPreview.revision })) }, t('avatarRestoreDefault')),
          h(Button, { onClick: () => finish(onCancel) }, t('cancel')),
          h(Button, { primary: true, disabled: !selected || (selected.source === 'builtin' && !selectedItem), onClick: apply }, t('avatarApply'))));
    }
    function readCreationPresentation(pluginJson: string): { name: string; displayName: string; profession: string } | null {
      try {
        const value = JSON.parse(pluginJson) as { name?: unknown; displayName?: unknown; profession?: unknown };
        if (typeof value.name !== 'string' || !/^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/.test(value.name)
          || typeof value.displayName !== 'string' || !value.displayName.trim()
          || typeof value.profession !== 'string' || !value.profession.trim()) return null;
        return { name: value.name, displayName: value.displayName.trim(), profession: value.profession.trim() };
      } catch { return null; }
    }

    function ExpertAvatarPreview({ t, displayName, url, defaultPreview, className, decorative = false }: {
      readonly t: Translate; readonly displayName: string; readonly url?: string;
      readonly defaultPreview: DefaultExpertAvatarPreview; readonly className: string; readonly decorative?: boolean;
    }): ReactTypes.ReactElement {
      const [failed, setFailed] = useState(false);
      useEffect(() => setFailed(false), [url]);
      const alt = decorative ? '' : t('avatarPreviewAlt').replace('{name}', displayName);
      if (url && !failed) return h('img', { className, src: url, alt, draggable: false, onError: () => setFailed(true) });
      return h('span', { className: `${className} dsc-avatar-default`, role: decorative ? undefined : 'img',
        'aria-label': decorative ? undefined : alt, 'aria-hidden': decorative ? true : undefined,
        style: { backgroundColor: defaultPreview.backgroundColor, color: defaultPreview.foregroundColor } }, defaultPreview.text);
    }

    function ExpertCreationManager({ ctx, t }: ConnectorProps): ReactTypes.ReactElement {
      const [description, setDescription] = useState(creationDraft.description);
      const [pluginJson, setPluginJson] = useState(creationDraft.pluginJson);
      const [agentMd, setAgentMd] = useState(creationDraft.agentMd);
      const [model, setModel] = useState<CreationModelOption | null>(null);
      const [modelOptions, setModelOptions] = useState<readonly CreationModelOption[]>([]);
      const [modelLoading, setModelLoading] = useState(true);
      const [modelError, setModelError] = useState('');
      const [modelRevision, setModelRevision] = useState(0);
      const [unavailableProviders, setUnavailableProviders] = useState<CreationModelCatalog['unavailableProviders']>([]);
      const [items, setItems] = useState<readonly { name: string; displayName: string; description: string; profession: string }[]>([]);
      const [unavailable, setUnavailable] = useState(0);
      const [jobId, setJobId] = useState(creationResume.jobId);
      const [uncertain, setUncertain] = useState(false);
      const [busy, setBusy] = useState(Boolean(creationResume.jobId));
      const [error, setError] = useState<ExpertCreationError | null>(null);
      const [notice, setNotice] = useState('');
      const [editing, setEditing] = useState<{ name: string; revision: string; avatarRevision: string | null } | null>(creationDraft.editing);
      const [avatarDraft, setAvatarDraft] = useState<ExpertAvatarDraft | null>(creationDraft.avatarDraft);
      const [defaultPreview, setDefaultPreview] = useState<DefaultExpertAvatarPreview | null>(creationDraft.defaultPreview);
      const [avatarPreviewUrl, setAvatarPreviewUrl] = useState(creationDraft.avatarPreviewUrl);
      const [avatarDirty, setAvatarDirty] = useState(creationDraft.avatarDirty);
      const [avatarPickerOpen, setAvatarPickerOpen] = useState(false);
      const [avatarError, setAvatarError] = useState('');
      const avatarTriggerRef = useRef<HTMLButtonElement | null>(null);
      const requestId = useRef(creationResume.requestId);
      const statusInFlight = useRef(false);
      const descriptionTooLarge = new TextEncoder().encode(description).byteLength > 4096;
      const presentation = readCreationPresentation(pluginJson);
      const displayName = presentation?.displayName ?? t('newExpertPlaceholder');
      const fallbackPreview = defaultPreview ?? fallbackAvatarPreview(displayName);
      useEffect(() => {
        creationDraft.description = description; creationDraft.pluginJson = pluginJson;
        creationDraft.agentMd = agentMd; creationDraft.editing = editing;
        creationDraft.avatarDraft = avatarDraft; creationDraft.defaultPreview = defaultPreview;
        creationDraft.avatarPreviewUrl = avatarPreviewUrl; creationDraft.avatarDirty = avatarDirty;
      }, [description, pluginJson, agentMd, editing, avatarDraft, defaultPreview, avatarPreviewUrl, avatarDirty]);
      useEffect(() => {
        let active = true;
        setModelLoading(true); setModelError(''); setModel(null); setModelOptions([]); setUnavailableProviders([]);
        void call<CreationModelCatalog>(ctx, 'expert.creation.model', {}).then((result) => {
          if (!active) return;
          const defaultOption = result.options.find((option) => option.provider === result.default.provider
            && option.model === result.default.model);
          const selected = defaultOption?.available ? defaultOption
            : result.options.find((option) => option.available) ?? defaultOption ?? null;
          setModelOptions(result.options); setUnavailableProviders(result.unavailableProviders); setModel(selected);
          setError((current) => current?.code === 'model_unavailable' ? null : current);
          if (!selected?.available) setModelError(t('creationModelEmpty'));
        }).catch(() => { if (active) setModelError(t('creationModelUnavailable')); })
          .finally(() => { if (active) setModelLoading(false); });
        return () => { active = false; };
      }, [ctx, modelRevision, t]);
      useEffect(() => {
        let active = true;
        invalidateExpertAvatars();
        void call<{ items: typeof items; unavailable: readonly string[] }>(ctx, 'expert.creation.list', {}).then((result) => {
          if (active) { setItems(result.items); setUnavailable(result.unavailable.length); }
        }).catch((reason: unknown) => { if (active) setError({ message: describeError(reason) }); });
        return () => { active = false; };
      }, [ctx]);
      useEffect(() => {
        if (!avatarDirty) return;
        const warn = (event: BeforeUnloadEvent): void => { event.preventDefault(); event.returnValue = ''; };
        window.addEventListener('beforeunload', warn);
        return () => window.removeEventListener('beforeunload', warn);
      }, [avatarDirty]);
      useEffect(() => {
        if (!presentation) return;
        let active = true;
        const timer = setTimeout(() => {
          void call<DefaultExpertAvatarPreview>(ctx, 'expert.avatar.default.get', {
            name: presentation.name, displayName: presentation.displayName,
          }).then((result) => {
            if (!active) return;
            setDefaultPreview(result); setAvatarError('');
            setAvatarDraft((current) => current?.source === 'default'
              ? { source: 'default', revision: result.revision } : current);
          }).catch(() => { if (active) setAvatarError(t('avatarPreviewUnavailable')); });
        }, 150);
        return () => { active = false; clearTimeout(timer); };
      }, [ctx, presentation?.name, presentation?.displayName, t]);
      useEffect(() => {
        if (!jobId || uncertain) return;
        let active = true;
        const check = (): void => {
          if (statusInFlight.current) return;
          statusInFlight.current = true;
          void call<{ status: 'running' | 'done' | 'failed'; pluginJson?: string; agentMd?: string; errorCode?: string; errorMessage?: string }>(ctx,
            'expert.creation.status', { jobId }).then((result) => {
            if (!active) return;
            if (result.status === 'running') { setBusy(true); setError(null); return; }
            const code = result.errorCode ?? 'generation_failed';
            if (result.status === 'failed' && code === 'outcome_unknown') {
              setBusy(false); setUncertain(true);
              setError({ message: t('creationExistingSessionUnknown'), code, detail: result.errorMessage });
              return;
            }
            setJobId(''); setBusy(false); setUncertain(false);
            if (result.status !== 'done' || !result.pluginJson || !result.agentMd) {
              creationResume.jobId = ''; persistCreationResume();
              requestId.current = ''; creationResume.requestId = '';
              setError({ message: creationFailureMessage(t, code), code, detail: result.errorMessage }); return;
            }
            creationDraft.pluginJson = result.pluginJson; creationDraft.agentMd = result.agentMd; creationDraft.editing = null;
            setPluginJson(result.pluginJson); setAgentMd(result.agentMd); setEditing(null); setError(null);
            prepareNewAvatar();
          }).catch((reason: unknown) => {
            if (active) {
              setBusy(false); setUncertain(true);
              setError({ message: `${creationUnknownMessage(t)}\n${t('creationError_status_unavailable')}`, code: creationErrorCode(reason) });
            }
          }).finally(() => { statusInFlight.current = false; });
        };
        check(); const timer = setInterval(check, 2_000);
        return () => { active = false; clearInterval(timer); };
      }, [ctx, jobId, uncertain, t]);
      const clearAvatar = (): void => {
        creationDraft.avatarDraft = null; creationDraft.defaultPreview = null;
        creationDraft.avatarPreviewUrl = ''; creationDraft.avatarDirty = false;
        setAvatarDraft(null); setDefaultPreview(null); setAvatarPreviewUrl(''); setAvatarDirty(false);
        setAvatarPickerOpen(false); setAvatarError('');
      };
      const prepareNewAvatar = (): void => {
        clearAvatar();
        setAvatarDraft({ source: 'default', revision: 'default-pending' });
      };
      const showAvatarDetail = (detail: ExpertCreationDetail): void => {
        setDefaultPreview(detail.defaultAvatar);
        setAvatarPreviewUrl(detail.avatar.status === 'ready' ? detail.avatar.avatar.dataUrl : '');
        setAvatarDraft(detail.avatar.status === 'ready' && detail.avatar.avatar.source === 'builtin'
          ? { source: 'builtin', assetId: detail.avatar.avatar.assetId, revision: detail.avatar.avatar.revision }
          : { source: 'default', revision: detail.defaultAvatar.revision });
        setAvatarDirty(false); setAvatarPickerOpen(false); setAvatarError('');
      };
      const generate = async (): Promise<void> => {
        if (!description.trim() || descriptionTooLarge || busy || jobId || !model?.available) return;
        if ((pluginJson || agentMd) && !window.confirm(t('creationDiscard'))) return;
        creationDraft.pluginJson = ''; creationDraft.agentMd = ''; creationDraft.editing = null;
        setBusy(true); setUncertain(false); setError(null); setNotice(''); setPluginJson(''); setAgentMd(''); setEditing(null);
        clearAvatar();
        requestId.current ||= `expertcreate_${crypto.randomUUID()}`;
        creationResume.requestId = requestId.current;
        creationResume.jobId = `expert-generation-${requestId.current}`;
        persistCreationResume();
        try {
          const result = await call<{ jobId: string }>(ctx, 'expert.creation.start', {
            requestId: requestId.current, description, provider: model.provider, model: model.model,
          });
          creationResume.jobId = result.jobId;
          persistCreationResume();
          setJobId(result.jobId);
        } catch (reason) {
          const code = creationErrorCode(reason);
          if (['invalid_request', 'model_unavailable', 'method_not_supported', 'payload_too_large', 'request_in_flight'].includes(code)) {
            creationResume.jobId = ''; creationResume.requestId = ''; persistCreationResume();
            requestId.current = ''; setJobId(''); setBusy(false);
            if (code === 'model_unavailable') setModelRevision((revision) => revision + 1);
            setError({ message: creationFailureMessage(t, code), code });
          } else {
            setJobId(creationResume.jobId); setBusy(false); setUncertain(true);
            setError({ message: code === 'idempotency_conflict'
              ? `${creationUnknownMessage(t)}\n${t('creationError_idempotency_conflict')}` : creationUnknownMessage(t), code });
          }
        }
      };
      const save = async (): Promise<void> => {
        setBusy(true); setError(null); setNotice('');
        const avatar = avatarDraft ? (avatarDraft.source === 'default'
          ? { source: 'default', revision: avatarDraft.revision }
          : { source: 'builtin', assetId: avatarDraft.assetId, revision: avatarDraft.revision }) : undefined;
        try {
          if (editing) {
            await call(ctx, 'expert.creation.update', {
              name: editing.name, expectedRevision: editing.revision, pluginJson, agentMd,
              ...(avatarDirty && avatar ? { avatar, expectedAvatarRevision: editing.avatarRevision } : {}),
            });
          } else {
            await call(ctx, 'expert.creation.save', { pluginJson, agentMd, ...(avatar ? { avatar } : {}) });
          }
          creationDraft.pluginJson = ''; creationDraft.agentMd = ''; creationDraft.description = ''; creationDraft.editing = null;
          setPluginJson(''); setAgentMd(''); setDescription(''); setEditing(null); clearAvatar(); requestId.current = '';
          creationResume.requestId = ''; creationResume.jobId = ''; persistCreationResume();
          setNotice(t('creationSaved'));
          invalidateExpertAvatars();
          await call<{ items: typeof items; unavailable: readonly string[] }>(ctx, 'expert.creation.list', {})
            .then((result) => { setItems(result.items); setUnavailable(result.unavailable.length); })
            .catch((reason: unknown) => setError({ message: describeError(reason) }));
        } catch (reason) {
          const code = typeof reason === 'object' && reason !== null && 'code' in reason && reason.code === 'conflict'
            ? 'conflict' : creationErrorCode(reason);
          setError({ message: code === 'conflict' ? t('creationSaveConflict') : describeError(reason),
            ...(code === 'conflict' ? {} : { code }) });
        } finally { setBusy(false); }
      };
      const cancelEditing = (): void => {
        if (!editing || !window.confirm(t('creationCancelEditConfirm'))) return;
        creationDraft.pluginJson = ''; creationDraft.agentMd = ''; creationDraft.editing = null;
        setPluginJson(''); setAgentMd(''); setEditing(null); clearAvatar();
      };
      const editExisting = async (name: string): Promise<void> => {
        if (busy || jobId) return;
        if ((pluginJson || agentMd) && !window.confirm(t('creationDiscard'))) return;
        setBusy(true); setError(null); setNotice('');
        try {
          const detail = await call<ExpertCreationDetail>(ctx, 'expert.creation.get', { name });
          const nextEditing = { name, revision: detail.revision,
            avatarRevision: detail.avatar.status === 'ready' ? detail.avatar.avatar.revision : null };
          creationDraft.pluginJson = detail.pluginJson; creationDraft.agentMd = detail.agentMd;
          creationResume.jobId = ''; creationResume.requestId = ''; persistCreationResume();
          creationDraft.editing = nextEditing;
          setJobId(''); setUncertain(false);
          setPluginJson(detail.pluginJson); setAgentMd(detail.agentMd); setEditing(nextEditing);
          showAvatarDetail(detail);
        } catch (reason) { setError({ message: describeError(reason) }); }
        finally { setBusy(false); }
      };
      return h('section', { className: 'dsc-card' },
        h('h2', { className: 'dsc-heading' }, t('creationTitle')),
        h('p', { className: 'dsc-copy' }, t('creationIntro')),
        modelLoading && h('p', { className: 'dsc-copy', role: 'status' }, t('creationModelLoading')),
        modelError && h('p', { className: 'dsc-error', role: 'alert' }, modelError),
        !modelLoading && (!model?.available || unavailableProviders.length > 0) && h('div', { className: 'dsc-actions' }, h(Button, {
          disabled: busy || Boolean(jobId),
          onClick: () => { setModelError(''); setModelRevision((revision) => revision + 1); },
        }, t('creationModelRetry'))),
        modelOptions.length > 0 && h('div', { className: 'dsc-field' },
          h('label', { htmlFor: 'dsc-creation-model' }, t('creationModel')),
          h('select', { id: 'dsc-creation-model', className: 'dsc-input', value: model ? creationModelKey(model) : '',
            disabled: busy || Boolean(jobId), onChange: (event: ReactTypes.ChangeEvent<HTMLSelectElement>) => {
              const selected = modelOptions.find((option) => creationModelKey(option) === event.target.value);
              if (!selected) return;
              setModel(selected); setModelError(''); setError(null); requestId.current = ''; creationResume.requestId = '';
            } }, modelOptions.map((option) => h('option', { key: creationModelKey(option), value: creationModelKey(option),
              disabled: !option.available }, `${option.providerName} / ${option.modelName}${option.available ? '' : ` · ${t('creationModelOptionUnavailable')}`}`))),
          model && h('p', { className: 'dsc-expert-copy', role: 'status' },
            t('creationModelSelected').replace('{model}', `${model.provider} / ${model.model}`))),
        unavailableProviders.length > 0 && h('p', { className: 'dsc-copy', role: 'status' },
          t('creationModelPartial').replace('{providers}', unavailableProviders.map((provider) => provider.name).join(', '))),
        h('div', { className: 'dsc-field' }, h('label', { htmlFor: 'dsc-creation-description' }, t('creationDescription')),
          h('textarea', { id: 'dsc-creation-description', className: 'dsc-textarea', value: description, disabled: busy,
            'aria-invalid': descriptionTooLarge, 'aria-describedby': descriptionTooLarge ? 'dsc-creation-description-error' : undefined,
            onChange: (event: ReactTypes.ChangeEvent<HTMLTextAreaElement>) => {
              creationDraft.description = event.target.value;
              setDescription(event.target.value); requestId.current = ''; creationResume.requestId = '';
            } }),
          descriptionTooLarge && h('p', { id: 'dsc-creation-description-error', className: 'dsc-error', role: 'alert' },
            t('creationDescriptionTooLarge'))),
        h('div', { className: 'dsc-actions' }, h(Button, {
          disabled: busy || Boolean(jobId) || !model?.available || !description.trim() || descriptionTooLarge, onClick: () => void generate() },
          busy ? t('creationGenerating') : t('creationGenerate'))),
        busy && h('p', { className: 'dsc-copy', role: 'status' }, t('creationGenerating')),
        error && h('div', { className: 'dsc-error', role: 'alert' }, h('div', null, error.message),
          (error.code || error.detail) && h('details', { className: 'dsc-error-details' },
            h('summary', null, t('creationTechnicalDetails')), h('pre', null, [error.code, error.detail].filter(Boolean).join('\n')))),
        jobId && (uncertain || error) && h('div', { className: 'dsc-actions' },
          uncertain && error?.code !== 'outcome_unknown' && h(Button, { onClick: () => setUncertain(false) }, t('creationCheckAgain')),
          h(Button, { onClick: () => {
            if (!window.confirm(t('creationAbandonConfirm'))) return;
            creationResume.jobId = ''; creationResume.requestId = ''; persistCreationResume();
            requestId.current = ''; setJobId(''); setBusy(false); setUncertain(false); setError(null);
          } }, t('creationAbandon'))),
        notice && h('p', { className: 'dsc-notice', role: 'status' }, notice),
        pluginJson && h('div', { className: 'dsc-section' },
          h('h3', null, t('creationPreview')),
          h('div', { className: 'dsc-creation-avatar', role: 'group', 'aria-label': t('creationAvatarTitle') },
            h('div', { className: 'dsc-creation-avatar-main' },
              h(ExpertAvatarPreview, { t, displayName, url: avatarPreviewUrl || undefined,
                defaultPreview: fallbackPreview, className: 'dsc-creation-avatar-image' }),
              h('div', { className: 'dsc-creation-avatar-copy' },
                h('strong', null, displayName),
                h('span', null, presentation?.profession ?? ''),
                h('span', { className: 'dsc-creation-avatar-state' },
                  avatarDirty ? t('creationAvatarPending') : t('creationAvatarCurrent'))),
              h('div', { className: 'dsc-creation-avatar-small' },
                h(ExpertAvatarPreview, { t, displayName, url: avatarPreviewUrl || undefined,
                  defaultPreview: fallbackPreview, className: 'dsc-creation-avatar-small-image' }),
                h('span', null, t('creationAvatarSmall')))),
            h('p', { className: 'dsc-copy' }, t('avatarDisplayOnly')),
            avatarError && h('p', { className: 'dsc-copy', role: 'status' }, avatarError),
            h('div', { className: 'dsc-actions' },
              h(Button, { buttonRef: avatarTriggerRef, disabled: busy, onClick: () => {
                if (!avatarDraft) setAvatarDraft({ source: 'default', revision: fallbackPreview.revision });
                setAvatarPickerOpen(true);
              } }, t(avatarPreviewUrl || avatarDraft?.source === 'builtin' ? 'creationAvatarChange' : 'creationAvatarChoose')),
              h(Button, { disabled: busy, onClick: () => {
                setAvatarDraft({ source: 'default', revision: fallbackPreview.revision });
                setAvatarPreviewUrl(''); setAvatarDirty(true);
              } }, t('avatarRestoreDefault'))),
            avatarPickerOpen && h(ExpertAvatarPicker, {
              ctx, t, displayName, defaultPreview: fallbackPreview,
              initialDraft: avatarDraft ?? { source: 'default', revision: fallbackPreview.revision },
              currentPreviewUrl: avatarPreviewUrl || undefined,
              onCancel: () => { setAvatarPickerOpen(false); avatarTriggerRef.current?.focus(); },
              onApply: (draft, previewUrl) => {
                setAvatarDraft(draft); setAvatarPreviewUrl(previewUrl ?? ''); setAvatarDirty(true);
                setAvatarPickerOpen(false); avatarTriggerRef.current?.focus();
              },
            })),
          h('div', { className: 'dsc-field' }, h('label', { htmlFor: 'dsc-creation-json' }, t('creationJson')),
            h('textarea', { id: 'dsc-creation-json', className: 'dsc-textarea', value: pluginJson,
              onChange: (event: ReactTypes.ChangeEvent<HTMLTextAreaElement>) => {
                creationDraft.pluginJson = event.target.value; setPluginJson(event.target.value);
              } })),
          h('div', { className: 'dsc-field' }, h('label', { htmlFor: 'dsc-creation-md' }, t('creationMarkdown')),
            h('textarea', { id: 'dsc-creation-md', className: 'dsc-textarea', value: agentMd,
              onChange: (event: ReactTypes.ChangeEvent<HTMLTextAreaElement>) => {
                creationDraft.agentMd = event.target.value; setAgentMd(event.target.value);
              } })),
          h('div', { className: 'dsc-actions' },
            editing && h(Button, { disabled: busy, onClick: cancelEditing }, t('creationCancelEdit')),
            h(Button, { primary: true, disabled: busy || !agentMd.trim(), onClick: () => void save() },
              t(editing ? 'creationEditSave' : 'creationSave')))),
        h('h3', { className: 'dsc-section' }, t('creationList')),
        unavailable > 0 && h('p', { className: 'dsc-error', role: 'alert' },
          t('creationInvalid').replace('{count}', String(unavailable))),
        !items.length ? h('p', { className: 'dsc-empty' }, t('creationEmpty')) : items.map((item) =>
          h('div', { className: 'dsc-expert-row', key: item.name },
            h('div', { className: 'dsc-expert-main' },
              h(GeneratedExpertAvatar, { ctx, t, name: item.name, displayName: item.displayName,
                className: 'dsc-expert-list-avatar' }),
              h('div', { className: 'dsc-expert-meta' },
                h('div', { className: 'dsc-expert-name' }, item.displayName),
                h('div', { className: 'dsc-expert-copy' }, item.profession, ' · ', item.description))),
            h(Button, { disabled: busy || Boolean(jobId), onClick: () => void editExisting(item.name) }, t('creationEdit')))));
    }

    function AssetInventoryPanel({ ctx, t }: ConnectorProps): ReactTypes.ReactElement {
      const [workspaces, setWorkspaces] = useState<readonly WorkspaceInfo[]>([]);
      const [workspaceLoading, setWorkspaceLoading] = useState(true);
      const [workspaceRevision, setWorkspaceRevision] = useState(0);
      const [workspaceId, setWorkspaceId] = useState('');
      const [inventory, setInventory] = useState<LocalAssetInventory | null>(null);
      const [filter, setFilter] = useState<'all' | 'skill' | 'mcp'>('all');
      const [loading, setLoading] = useState(false);
      const [error, setError] = useState('');
      const revision = useRef(0);
      useEffect(() => () => { revision.current += 1; }, []);
      useEffect(() => {
        let active = true;
        setWorkspaceLoading(true);
        setError('');
        void call<WorkspaceInfo[]>(ctx, 'workspace.list').then((items) => {
          if (active) { setWorkspaces(items); setWorkspaceId((current) => current || items[0]?.id || ''); setWorkspaceLoading(false); }
        }).catch((reason: unknown) => { if (active) { setError(describeError(reason)); setWorkspaceLoading(false); } });
        return () => { active = false; };
      }, [ctx, workspaceRevision]);
      const refresh = async (): Promise<void> => {
        const current = ++revision.current;
        setLoading(true); setError(''); setInventory(null);
        try {
          const result = await call<LocalAssetInventory>(ctx, 'asset.local.list', { workspaceId });
          if (current === revision.current) setInventory(result);
        } catch (reason) { if (current === revision.current) setError(describeError(reason)); }
        finally { if (current === revision.current) setLoading(false); }
      };
      return h('section', { className: 'dsc-card' },
        h('h2', { className: 'dsc-heading' }, t('assetInventory')),
        h('p', { className: 'dsc-copy' }, t('assetInventoryIntro')),
        h('div', { className: 'dsc-asset-controls' }, h('label', { htmlFor: 'dsc-asset-workspace' }, t('assetWorkspace')),
          h('select', { id: 'dsc-asset-workspace', value: workspaceId, onChange: (event: ReactTypes.ChangeEvent<HTMLSelectElement>) => {
            revision.current += 1; setLoading(false); setError(''); setWorkspaceId(event.target.value); setInventory(null);
          } }, workspaces.map((item) => h('option', { key: item.id, value: item.id }, item.title))),
          h(Button, { disabled: !workspaceId || loading || workspaceLoading, onClick: () => void refresh() }, t(inventory ? 'assetRefresh' : 'assetStart')),
          !workspaceId && !workspaceLoading && error && h(Button, { onClick: () => setWorkspaceRevision((value) => value + 1) }, t('assetRetryWorkspaces'))),
        error && h('p', { className: 'dsc-error', role: 'alert' }, error),
        loading && h('p', { className: 'dsc-copy', role: 'status' }, t('assetLoading')),
        workspaceLoading && h('p', { className: 'dsc-copy', role: 'status' }, t('assetWorkspaceLoading')),
        !workspaceLoading && !workspaceId && !error && h('p', { className: 'dsc-copy' }, t('assetNone')),
        inventory && h(React.Fragment, null,
          h('p', { className: 'dsc-copy', role: 'status' }, t('assetPartial')
            .replace('{skills}', t(inventory.discovery.skills === 'complete-global-only' ? 'assetDiscoveryComplete'
              : inventory.discovery.skills === 'incomplete-global-only' ? 'assetDiscoveryIncomplete' : 'assetDiscoveryUnavailable'))
            .replace('{mcp}', t(inventory.discovery.mcp === 'global-only' ? 'assetDiscoveryGlobal' : 'assetDiscoveryUnavailable'))),
          inventory.truncated && h('p', { className: 'dsc-copy' }, t('assetTruncated')),
          h('div', { className: 'dsc-actions' }, (['all', 'skill', 'mcp'] as const).map((kind) =>
            h(Button, { key: kind, 'aria-pressed': filter === kind, onClick: () => setFilter(kind) }, kind === 'all' ? t('assetInventory') : kind))),
          !inventory.items.length && h('p', { className: 'dsc-copy' }, t('assetEmpty')),
          inventory.items.length > 0 && !inventory.items.some((item) => filter === 'all' || filter === item.kind)
            && h('p', { className: 'dsc-copy' }, t('assetFilterEmpty')),
          inventory.items.filter((item) => filter === 'all' || filter === item.kind).map((item, index) =>
            h('div', { className: 'dsc-expert-row', key: `${item.kind}:${item.name}:${index}` },
              h('div', { className: 'dsc-expert-meta' }, h('div', { className: 'dsc-expert-name' }, item.name),
                h('div', { className: 'dsc-expert-copy' }, `${item.kind} · ${item.source} · ${item.scope} · ${item.state}${item.detail ? ` · ${item.detail}` : ''}`))))));
    }

    function Connector({ ctx, t, colorScheme }: ConnectorProps & { readonly colorScheme: ColorScheme }): ReactTypes.ReactElement {
      const [panelSection, setPanelSection] = useState<'connection' | 'assets'>('connection');
      const [assetView, setAssetView] = useState<'creation' | 'inventory'>('creation');
      const [status, setStatus] = useState<ConnectorStatus | null>(null);
      const [workspaces, setWorkspaces] = useState<WorkspaceInfo[]>([]);
      const [pendingInteractions, setPendingInteractions] = useState<readonly PendingDesktopInteraction[]>([]);
      const [questionDraft, setQuestionDraft] = useState<Record<string, { selected: string[]; custom: string }>>({});
      const [serverUrl, setServerUrl] = useState('');
      const [pairingCode, setPairingCode] = useState('');
      const [deviceName, setDeviceName] = useState('DSH Desktop');
      const [selected, setSelected] = useState<string[]>([]);
      const [scopes, setScopes] = useState<Record<ConnectorScope, boolean>>({ read: true, prompt: true, approve: false, cancel: true, speech: false });
      // null means "no pending edit": the card then mirrors the persisted grant.
      const [grantDraft, setGrantDraft] = useState<{ workspaces: string[]; scopes: ConnectorScope[] } | null>(null);
      const [grantWorkspaceQuery, setGrantWorkspaceQuery] = useState('');
      const [grantOnlySelected, setGrantOnlySelected] = useState(false);
      const grantWorkspaceListRef = useRef<HTMLDivElement | null>(null);
      const [busy, setBusy] = useState('');
      const [error, setError] = useState('');
      const [notice, setNotice] = useState('');
      const [showPairing, setShowPairing] = useState(false);
      const initialized = useRef(false);
      const refreshGeneration = useRef(0);

      const refresh = useCallback(async (): Promise<void> => {
        const generation = ++refreshGeneration.current;
        const [nextStatus, nextWorkspaces, nextPending] = await Promise.all([
          call<ConnectorStatus>(ctx, 'status.get'), call<WorkspaceInfo[]>(ctx, 'workspace.list'),
          call<PendingDesktopInteraction[]>(ctx, 'interaction.pending'),
        ]);
        if (generation !== refreshGeneration.current) return;
        setStatus(nextStatus);
        setWorkspaces(nextWorkspaces);
        setPendingInteractions(nextPending);
        if (!initialized.current) {
          setServerUrl(nextStatus.serverUrl ?? 'http://127.0.0.1:8787');
          setDeviceName(nextStatus.deviceName ?? 'DSH Desktop');
          initialized.current = true;
        }
      }, [ctx]);

      useEffect(() => {
        let active = true;
        const load = (): void => {
          void refresh().catch((reason: unknown) => { if (active) setError(describeError(reason)); });
        };
        load();
        const timer = setInterval(load, 2_000);
        return () => { active = false; refreshGeneration.current += 1; clearInterval(timer); };
      }, [refresh]);

      useEffect(() => {
        if (grantWorkspaceListRef.current) grantWorkspaceListRef.current.scrollTop = 0;
      }, [grantWorkspaceQuery, grantOnlySelected]);

      const run = async (name: string, action: () => unknown | Promise<unknown>, successMessage?: string): Promise<void> => {
        setBusy(name); setError(''); setNotice('');
        try {
          await action();
        } catch (reason) {
          console.warn(`DSH Connect ${name} failed`, reason);
          setError(describeError(reason));
          setBusy('');
          return;
        }
        // The action is committed; a later polling failure is not an action failure.
        try { await refresh(); } catch (reason) { console.warn('DSH Connect status refresh failed', reason); }
        if (successMessage) setNotice(successMessage);
        setBusy('');
      };

      const confirmServerChange = (): boolean => {
        if (!status?.deviceId || !status.serverUrl) return true;
        const current = status.serverUrl.trim().replace(/\/+$/, '');
        const next = serverUrl.trim().replace(/\/+$/, '');
        return current === next || window.confirm(t('changeServerConfirm'));
      };
      const saveSettings = (): void => {
        if (!confirmServerChange()) return;
        void run('settings', () => call(ctx, 'settings.update', {
          serverUrl, deviceName, confirmServerChange: true,
        }), t('saved'));
      };
      const startPairing = (): void => {
        if (!confirmServerChange()) return;
        // Every new challenge starts from the safe defaults; a re-pair must not
        // inherit workspaces or high-risk scopes from the previous device.
        setSelected([]);
        setScopes({ read: true, prompt: true, approve: false, cancel: true, speech: false });
        void run('pair', async () => {
          setShowPairing(false);
          await call(ctx, 'pair.start', { serverUrl, pairingCode, deviceName });
          setPairingCode('');
        });
      };
      const authorize = (): void => {
        const grants: WorkspaceGrant[] = workspaces.filter((workspace) => selected.includes(workspace.id))
          .map((workspace) => ({ id: workspace.id, name: workspace.title, path: workspace.path }));
        const actions = SCOPE_OPTIONS.map(([scope]) => scope).filter((scope) => scopes[scope]);
        if (!grants.length) { setError(t('noWorkspace')); return; }
        if (!actions.length) { setError(t('noScope')); return; }
        console.info('DSH Connect authorization submitted', { workspaceCount: grants.length, scopes: actions });
        void run('authorize', () => call(ctx, 'pair.authorize', { workspaces: grants, scopes: actions }), t('paired'));
      };
      const toggleWorkspace = (id: string): void => setSelected((current) => current.includes(id) ? current.filter((item) => item !== id) : [...current, id]);
      const toggleScope = (scope: ConnectorScope): void => setScopes((current) => ({ ...current, [scope]: !current[scope] }));
      const selectAccessLevel = (level: 'control' | 'read'): void => setScopes((current) => ({
        ...current,
        read: true,
        prompt: level === 'control',
        cancel: level === 'control',
      }));

      // The post-pairing editor edits a draft instead of the persisted status so
      // the 2s status poll never overwrites half-finished selections. A null
      // draft always mirrors whatever the Server currently has.
      const baseGrant = (): { workspaces: string[]; scopes: ConnectorScope[] } => ({
        workspaces: status ? status.workspaces.map((workspace) => workspace.id) : [],
        scopes: status ? [...status.scopes] : [],
      });
      const toggleGrantWorkspace = (id: string): void => {
        setGrantDraft((current) => {
          const base = current ?? baseGrant();
          return {
            ...base,
            workspaces: base.workspaces.includes(id)
              ? base.workspaces.filter((item) => item !== id)
              : [...base.workspaces, id],
          };
        });
      };
      const toggleAllGrantWorkspaces = (): void => {
        setGrantDraft((current) => {
          const base = current ?? baseGrant();
          const allSelected = workspaces.length > 0 && workspaces.every((workspace) => base.workspaces.includes(workspace.id));
          // Search and filters only change visibility. Bulk selection always
          // operates on the complete workspace list, never just visible rows.
          return { ...base, workspaces: allSelected ? [] : workspaces.map((workspace) => workspace.id) };
        });
      };
      const toggleGrantScope = (scope: ConnectorScope): void => {
        setGrantDraft((current) => {
          const base = current ?? baseGrant();
          return {
            ...base,
            scopes: base.scopes.includes(scope)
              ? base.scopes.filter((item) => item !== scope)
              : [...base.scopes, scope],
          };
        });
      };
      const saveGrants = (): void => {
        if (!status) return;
        const chosen = grantDraft ?? baseGrant();
        // The Server refuses an empty grant, so fail here with a precise reason.
        const grants: WorkspaceGrant[] = workspaces
          .filter((workspace) => chosen.workspaces.includes(workspace.id))
          .map((workspace) => ({ id: workspace.id, name: workspace.title, path: workspace.path }));
        if (!grants.length) { setError(t('noWorkspace')); return; }
        const actions = SCOPE_OPTIONS.map(([scope]) => scope).filter((scope) => chosen.scopes.includes(scope));
        if (!actions.length) { setError(t('noScope')); return; }
        void run('grants', async () => {
          await call(ctx, 'pair.updateGrants', { workspaces: grants, scopes: actions });
          setGrantDraft(null);
        }, t('grantsSaved'));
      };

      const decide = (item: PendingDesktopInteraction, decision?: 'allow-once' | 'reject'): void => {
        const answers = item.questions?.map((question) => {
          const draft = questionDraft[`${item.interactionId}:${question.id}`];
          return { id: question.id, selected: draft?.selected ?? [], ...(draft?.custom.trim() ? { custom: draft.custom.trim() } : {}) };
        });
        void run('decide', async () => {
          await call(ctx, 'interaction.decide', {
            interactionId: item.interactionId, kind: item.kind,
            ...(item.kind === 'approval' ? { decision } : { answers }),
          });
          setPendingInteractions((current) => current.filter((pending) => pending.interactionId !== item.interactionId));
        }, t('decisionRecorded'));
      };
      const updateQuestion = (key: string, selected: string[], custom?: string): void => {
        setQuestionDraft((draft) => ({ ...draft, [key]: { selected, custom: custom ?? draft[key]?.custom ?? '' } }));
      };
      const takeOver = (interactionId: string): void => {
        void run('takeover', async () => {
          await call(ctx, 'interaction.takeover', { interactionId });
          setPendingInteractions((current) => current.filter((item) => item.interactionId !== interactionId));
        }, t('takeoverStarted'));
      };

      const currentGrant = grantDraft ?? baseGrant();
      const selectedWorkspaceSet = new Set(currentGrant.workspaces);
      const selectedWorkspaceCount = workspaces.filter((workspace) => selectedWorkspaceSet.has(workspace.id)).length;
      const allGrantWorkspacesSelected = workspaces.length > 0 && selectedWorkspaceCount === workspaces.length;
      const normalizedGrantWorkspaceQuery = grantWorkspaceQuery.trim().toLowerCase();
      const visibleGrantWorkspaces = workspaces.filter((workspace) => {
        if (grantOnlySelected && !selectedWorkspaceSet.has(workspace.id)) return false;
        return !normalizedGrantWorkspaceQuery
          || `${workspace.title} ${workspace.path}`.toLowerCase().includes(normalizedGrantWorkspaceQuery);
      });
      const grantSelectionValid = selectedWorkspaceCount > 0 && currentGrant.scopes.length > 0;
      const workspaceListSummary = t('workspaceListSummary')
        .replace('{visible}', String(visibleGrantWorkspaces.length))
        .replace('{total}', String(workspaces.length));
      const selectedWorkspaceSummary = t('selectedWorkspaceSummary').replace('{count}', String(selectedWorkspaceCount));
      const grantDirty = Boolean(status && grantDraft
        && (!sameSet(grantDraft.workspaces, status.workspaces.map((workspace) => workspace.id))
          || !sameSet(grantDraft.scopes, status.scopes)));
      const settingsCard = h('section', { className: 'dsc-card' },
        h('h2', { className: 'dsc-heading' }, t('settings')),
        h('p', { className: 'dsc-copy' }, t('settingsCopy')),
        h(Field, { label: t('server'), value: serverUrl, onChange: (event) => setServerUrl(event.target.value), placeholder: 'https://connect.example.com', autoComplete: 'url' }),
        h(Field, { label: t('deviceName'), value: deviceName, onChange: (event) => setDeviceName(event.target.value), maxLength: 256 }),
        h('div', { className: 'dsc-actions' },
          h(Button, { disabled: Boolean(busy) || !serverUrl.trim() || !deviceName.trim(), onClick: saveSettings }, busy === 'settings' ? t('saving') : t('save'))));

      let content: ReactTypes.ReactNode;
      if (!status) {
        content = h('section', { className: 'dsc-card' }, error
          ? h(React.Fragment, null,
            h('p', { className: 'dsc-copy' }, t('loadFailed')),
            h('div', { className: 'dsc-actions' }, h(Button, {
              onClick: () => { setError(''); void refresh().catch((reason: unknown) => setError(describeError(reason))); },
            }, t('retry'))))
          : t('loading'));
      } else if (status.deviceId && !showPairing && !status.challenge) {
        content = h(React.Fragment, null,
          h('section', { className: 'dsc-card' },
            h('div', { style: { display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 14 } },
              h('h2', { className: 'dsc-heading', style: { margin: 0 } }, status.deviceName ?? deviceName),
              h('span', { className: `dsc-badge ${status.connected ? 'dsc-online' : 'dsc-offline'}` }, status.connected ? t('connected') : t('offline'))),
            h('div', { className: 'dsc-row' }, h('span', null, t('server')), h('span', { className: 'dsc-value' }, status.serverUrl)),
            h('div', { className: 'dsc-row' }, h('span', null, t('fingerprint')), h('span', { className: 'dsc-value' }, status.fingerprint)),
            h('div', { className: 'dsc-row' }, h('span', null, t('deviceId')), h('span', { className: 'dsc-value' }, status.deviceId)),
            h('div', { className: 'dsc-row' }, h('span', null, t('version')), h('span', { className: 'dsc-value' }, status.connectorVersion)),
            h('div', { className: 'dsc-section' }, t('listDiagnosticTitle')),
            (status.sessionListDiagnostics?.length ?? 0) === 0
              ? h('div', { className: 'dsc-empty' }, t('listDiagnosticEmpty'))
              : status.sessionListDiagnostics?.slice(0, 5).map((entry) => {
                const stage = entry.hostTimedOut && !entry.hostFinished ? t('listHostPending')
                  : entry.stage === 'host_started' ? t('listHostStarted')
                    : entry.stage === 'host_finished' ? t('listHostFinished')
                      : entry.stage === 'response_constructed' ? t('listResponseConstructed')
                        : entry.stage === 'send_queued' ? t('listSendQueued')
                          : entry.stage === 'send_failed' ? t(entry.sendCategory === 'payload_too_large' ? 'listSendTooLarge' : 'listSendFailed')
                            : entry.stage === 'response_bytes' ? t('listResponseConstructed') : t('listReceived');
                const duration = entry.hostElapsedMs === undefined ? '' : ` · ${t('listElapsed').replace('{ms}', String(entry.hostElapsedMs))}`;
                const bytes = entry.responseBytes === undefined ? '' : ` · ${t('listBytes').replace('{bytes}', String(entry.responseBytes))}`;
                return h('div', { className: 'dsc-row', key: entry.requestHash },
                  h('span', null, `${entry.observedAt} · ${entry.requestHash}`),
                  h('span', { className: 'dsc-value' }, `${stage}${entry.hostTimedOut && entry.hostFinished ? ` · ${t('listTimedOut')}` : ''}${duration}${bytes}`));
              }),
            h('div', { className: 'dsc-actions' },
              h(Button, { onClick: () => setShowPairing(true) }, t('rePair')),
              status.connected
                ? h(Button, { disabled: Boolean(busy), onClick: () => void run('disconnect', () => call(ctx, 'connection.disconnect'), t('disconnected')) }, t('disconnect'))
                : h(Button, { primary: true, disabled: Boolean(busy), onClick: () => void run('connect', () => call(ctx, 'connection.connect')) }, t('retry')))),
          pendingInteractions.length > 0 && h('section', { className: 'dsc-card', 'aria-label': t('pendingTitle') },
            h('h2', { className: 'dsc-heading' }, t('pendingTitle')),
            h('p', { className: 'dsc-copy' }, t('pendingCopy')),
            pendingInteractions.map((item) => {
              const remaining = Math.max(0, Math.ceil((Date.parse(item.expiresAt) - Date.now()) / 1_000));
              const blocked = Boolean(busy) || remaining === 0;
              return h('div', { className: 'dsc-pending-item', key: item.interactionId },
                h('div', { className: 'dsc-pending-detail' },
                  h('div', { className: 'dsc-pending-title' }, item.title),
                  h('div', { className: 'dsc-pending-meta' },
                    `${t(item.kind === 'approval' ? 'pendingApproval' : 'pendingQuestion')} · ${item.sessionId} · ${t('pendingRemaining').replace('{seconds}', String(remaining))}`),
                  item.reason && h('p', { className: 'dsc-pending-reason' }, item.reason)),
                item.kind === 'question' && item.questions?.map((question) => {
                  const key = `${item.interactionId}:${question.id}`;
                  const draft = questionDraft[key] ?? { selected: [], custom: '' };
                  return h('div', { className: 'dsc-pending-question', key },
                    question.header && h('strong', null, question.header),
                    h('div', null, question.question),
                    question.detail && h('p', { className: 'dsc-copy' }, question.detail),
                    question.options?.map((option) => h('label', { key: option.label },
                      h('input', {
                        type: question.multiSelect ? 'checkbox' : 'radio', name: key,
                        checked: draft.selected.includes(option.label), disabled: blocked,
                        onChange: () => updateQuestion(key, question.multiSelect
                          ? draft.selected.includes(option.label)
                            ? draft.selected.filter((label) => label !== option.label)
                            : [...draft.selected, option.label]
                          : [option.label]),
                      }), ` ${option.label}`, option.description && h('small', null, ` — ${option.description}`))),
                    h('input', { type: 'text', className: 'dsc-input', value: draft.custom,
                      placeholder: t('questionCustom'), disabled: blocked, maxLength: 4096,
                      onChange: (event) => updateQuestion(key, draft.selected, event.target.value) }));
                }),
                h('div', { className: 'dsc-pending-actions' },
                  item.kind === 'approval'
                    ? h(React.Fragment, null,
                      h(Button, { disabled: blocked, onClick: () => decide(item, 'reject') }, t('rejectOnce')),
                      h(Button, { primary: true, disabled: blocked, onClick: () => decide(item, 'allow-once') }, busy === 'decide' ? t('deciding') : t('allowOnce')))
                    : h(Button, { primary: true, disabled: blocked, onClick: () => decide(item) }, busy === 'decide' ? t('deciding') : t('sendAnswers')),
                  h(Button, { disabled: blocked, onClick: () => takeOver(item.interactionId) }, busy === 'takeover' ? t('takingOver') : t('takeover'))));
            })),
          settingsCard,
          h('section', { className: 'dsc-card dsc-grant-card' },
            h('div', { style: { display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', gap: 12 } },
              h('h2', { className: 'dsc-heading', style: { margin: 0 } }, t('grantTitle')),
              h('span', { className: `dsc-badge ${grantDirty ? 'dsc-offline' : 'dsc-online'}` }, grantDirty ? t('grantDirty') : t('grantSaved'))),
            h('p', { className: 'dsc-copy' }, t('grantCopy')),
            h('div', { className: 'dsc-grant-section-head' },
              h('div', { className: 'dsc-section' }, t('grantedWorkspaces'),
                h('span', { className: 'dsc-grant-count' }, `${selectedWorkspaceCount} / ${workspaces.length}`)),
              h('label', { className: 'dsc-select-all', title: t('selectAllWorkspacesHint') },
                h('input', {
                  type: 'checkbox', checked: allGrantWorkspacesSelected,
                  disabled: Boolean(busy) || workspaces.length === 0,
                  'aria-checked': allGrantWorkspacesSelected ? 'true' : selectedWorkspaceCount > 0 ? 'mixed' : 'false',
                  'aria-label': t(allGrantWorkspacesSelected ? 'clearAllWorkspaces' : 'selectAllWorkspaces'),
                  ref: (input: HTMLInputElement | null) => {
                    if (input) input.indeterminate = selectedWorkspaceCount > 0 && !allGrantWorkspacesSelected;
                  },
                  onChange: toggleAllGrantWorkspaces,
                }),
                h('span', null, t(allGrantWorkspacesSelected ? 'clearAllWorkspaces' : 'selectAllWorkspaces')))),
            h('div', { className: 'dsc-grant-tools' },
              h('input', {
                className: 'dsc-input dsc-grant-search', type: 'search', value: grantWorkspaceQuery,
                disabled: Boolean(busy) || workspaces.length === 0,
                onChange: (event) => setGrantWorkspaceQuery(event.target.value),
                placeholder: t('searchWorkspaces'), 'aria-label': t('searchWorkspaces'), autoComplete: 'off',
              }),
              h('button', {
                type: 'button', className: `dsc-selected-only ${grantOnlySelected ? 'dsc-on' : ''}`,
                disabled: Boolean(busy) || workspaces.length === 0,
                onClick: () => setGrantOnlySelected((current) => !current), 'aria-pressed': grantOnlySelected,
              }, t('selectedOnly'))),
            h('div', { className: 'dsc-grant-workspace-list', role: 'group', 'aria-label': t('grantedWorkspaces'), ref: grantWorkspaceListRef },
              workspaces.length === 0
                ? h('div', { className: 'dsc-empty' }, '—')
                : visibleGrantWorkspaces.length
                  ? visibleGrantWorkspaces.map((workspace) => {
                    const on = selectedWorkspaceSet.has(workspace.id);
                    return h('label', { className: `dsc-check dsc-grant-workspace ${on ? 'dsc-on' : ''}`, key: workspace.id },
                      h('input', {
                        type: 'checkbox', checked: on, disabled: Boolean(busy),
                        onChange: () => toggleGrantWorkspace(workspace.id),
                      }),
                      h('div', null,
                        h('div', { className: 'dsc-check-title' }, workspace.title),
                        h('div', { className: 'dsc-check-copy', title: workspace.path }, workspace.path)),
                      on && h('span', { className: 'dsc-grant-selected' }, t('selected')));
                  })
                  : h('div', { className: 'dsc-grant-empty' },
                    h('div', null, t('noWorkspaceMatches')),
                    h(Button, {
                      onClick: () => { setGrantWorkspaceQuery(''); setGrantOnlySelected(false); },
                    }, t('clearWorkspaceFilter')))),
            workspaces.length > 0 && h('div', { className: 'dsc-grant-list-foot' },
              h('span', null, workspaceListSummary + (workspaces.length > 5 ? ` · ${t('workspaceListScroll')}` : '')),
              h('span', null, `${grantWorkspaceQuery || grantOnlySelected ? `${t('filterKeepsSelection')} · ` : ''}${selectedWorkspaceSummary}`)),
            h('div', { className: 'dsc-grant-section-head' },
              h('div', { className: 'dsc-section' }, t('grantedScopes'),
                h('span', { className: 'dsc-grant-count' }, `${currentGrant.scopes.length} / ${SCOPE_OPTIONS.length}`))),
            h('div', { className: 'dsc-scopes dsc-grant-scopes' }, SCOPE_OPTIONS.map(([scope]) =>
              h('label', { className: `dsc-check ${currentGrant.scopes.includes(scope) ? 'dsc-on' : ''}`, key: scope },
                h('input', {
                  type: 'checkbox', checked: currentGrant.scopes.includes(scope), disabled: Boolean(busy),
                  onChange: () => toggleGrantScope(scope),
                }),
                h('span', { className: 'dsc-check-title' }, scopeLabel(t, scope))))),
            !grantSelectionValid && h('div', { className: 'dsc-error dsc-grant-validation', role: 'alert' }, t('grantsInvalid')),
            !status.connected && h('div', { className: 'dsc-empty' }, t('grantsOffline')),
            h('div', { className: 'dsc-warning' }, t('grantWarning')),
            h('div', { className: 'dsc-grant-save-bar' },
              h('div', { className: 'dsc-grant-save-copy' }, t(grantDirty ? 'grantSaveDirty' : 'grantSaveClean')),
              h('div', { className: 'dsc-grant-save-actions' },
                grantDirty && h(Button, { disabled: Boolean(busy), onClick: () => setGrantDraft(null) }, t('resetGrants')),
                h(Button, {
                  primary: true,
                  disabled: Boolean(busy) || !status.connected || !grantDirty || !grantSelectionValid,
                  onClick: saveGrants,
                }, busy === 'grants' ? t('saving') : t('saveGrants'))))),
        );
      } else if (status.challenge) {
        const challenge: PublicChallenge = status.challenge;
        content = h('section', { className: 'dsc-card' },
          h('h2', { className: 'dsc-heading' }, t('challengeTitle')), h('p', { className: 'dsc-copy' }, t('challengeCopy')),
          h('div', { className: 'dsc-row' }, h('span', null, t('server')), h('span', { className: 'dsc-value' }, status.serverUrl)),
          h('div', { className: 'dsc-row' }, h('span', null, t('fingerprint')), h('span', { className: 'dsc-value' }, challenge.fingerprint)),
          challenge.ownerAccount && h('div', { className: 'dsc-row' }, h('span', null, t('ownerAccount')), h('span', { className: 'dsc-value' }, challenge.ownerAccount)),
          h('div', { className: 'dsc-row' }, h('span', null, t('deviceId')), h('span', { className: 'dsc-value' }, challenge.deviceId)),
          h('div', { className: 'dsc-section' }, t('workspace')),
          h('p', { className: 'dsc-copy dsc-pairing-hint' }, t('workspaceConfirmation')),
          workspaces.length
            ? workspaces.map((workspace) => h('label', { className: 'dsc-check', key: workspace.id },
              h('input', { type: 'checkbox', checked: selected.includes(workspace.id), onChange: () => toggleWorkspace(workspace.id) }),
              h('div', null, h('div', { className: 'dsc-check-title' }, workspace.title), h('div', { className: 'dsc-check-copy' }, workspace.path))))
            : h('div', { className: 'dsc-empty' }, '—'),
          h('div', { className: 'dsc-section' }, t('controlLevel')),
          h('div', { className: 'dsc-scopes dsc-pairing-levels', role: 'radiogroup', 'aria-label': t('controlLevel') },
            h('label', { className: `dsc-check ${scopes.prompt && scopes.cancel ? 'dsc-on' : ''}` },
              h('input', { type: 'radio', name: 'dsh-connect-access-level', checked: scopes.prompt && scopes.cancel, onChange: () => selectAccessLevel('control') }),
              h('div', null, h('div', { className: 'dsc-check-title' }, t('pairingControl')), h('div', { className: 'dsc-check-copy' }, t('pairingControlCopy')))),
            h('label', { className: `dsc-check ${!scopes.prompt && !scopes.cancel ? 'dsc-on' : ''}` },
              h('input', { type: 'radio', name: 'dsh-connect-access-level', checked: !scopes.prompt && !scopes.cancel, onChange: () => selectAccessLevel('read') }),
              h('div', null, h('div', { className: 'dsc-check-title' }, t('pairingReadOnly')), h('div', { className: 'dsc-check-copy' }, t('pairingReadOnlyCopy'))))),
          h('div', { className: 'dsc-section' }, t('additionalPermissions')),
          h('label', { className: 'dsc-check' },
            h('input', { type: 'checkbox', checked: scopes.approve, onChange: () => toggleScope('approve') }),
            h('div', null, h('div', { className: 'dsc-check-title' }, t('pairingApprove')), h('div', { className: 'dsc-check-copy' }, t('pairingApproveCopy')))),
          h('label', { className: 'dsc-check' },
            h('input', { type: 'checkbox', checked: scopes.speech, onChange: () => toggleScope('speech') }),
            h('span', { className: 'dsc-check-title' }, t('speech'))),
          error && h('div', { className: 'dsc-error', role: 'alert' }, error),
          h('div', { className: 'dsc-warning' }, t('warning')),
          h('div', { className: 'dsc-actions' },
            h(Button, { disabled: Boolean(busy), onClick: () => void run('cancel', () => call(ctx, 'pair.cancel'), t('cancelled')) }, t('cancel')),
            h(Button, { primary: true, disabled: Boolean(busy), onClick: authorize }, busy === 'authorize' ? t('authorizing') : t('authorize'))));
      } else {
        content = h(React.Fragment, null,
          settingsCard,
          h('section', { className: 'dsc-card' },
            h('h2', { className: 'dsc-heading' }, t('connect')), h('p', { className: 'dsc-copy' }, t('pairHelp')),
            h(Field, { label: t('code'), value: pairingCode, onChange: (event) => setPairingCode(event.target.value), placeholder: 'DC-XXXX-XXXX', autoComplete: 'off' }),
            h('div', { className: 'dsc-actions' },
              status.deviceId && h(Button, { onClick: () => setShowPairing(false) }, t('back')),
              h(Button, {
                primary: true,
                disabled: Boolean(busy) || !serverUrl.trim() || !pairingCode.trim() || !deviceName.trim(),
                onClick: startPairing,
              }, busy === 'pair' ? t('connecting') : t('savePair')))));
      }

      return h('div', { className: 'dsc-root', 'data-theme': colorScheme }, h('main', { className: 'dsc-wrap' },
        h('header', { className: 'dsc-brand' }, h('div', { className: 'dsc-logo' }, h(Icon)), h('div', null, h('div', { className: 'dsc-title' }, t('title')), h('div', { className: 'dsc-sub' }, t('subtitle')))),
        h('div', { className: 'dsc-panel-tabs', role: 'group', 'aria-label': t('experts') },
          h('button', { type: 'button', 'aria-pressed': panelSection === 'connection', className: `dsc-panel-tab ${panelSection === 'connection' ? 'on' : ''}`, onClick: () => setPanelSection('connection') }, t('expertConnection')),
          h('button', { type: 'button', 'aria-pressed': panelSection === 'assets', className: `dsc-panel-tab ${panelSection === 'assets' ? 'on' : ''}`, onClick: () => setPanelSection('assets') }, t('experts'))),
        panelSection === 'assets' ? h(React.Fragment, null,
          h('div', { className: 'dsc-panel-tabs' },
            h(Button, { 'aria-pressed': assetView === 'creation', onClick: () => setAssetView('creation') }, t('creationPanelTab')),
            h(Button, { 'aria-pressed': assetView === 'inventory', onClick: () => setAssetView('inventory') }, t('assetInventoryTab'))),
          assetView === 'creation' ? h(ExpertCreationManager, { ctx, t }) : h(AssetInventoryPanel, { ctx, t }))
          : h(React.Fragment, null,
        error && !status?.challenge && h('div', { className: 'dsc-error', role: 'alert' }, error),
        notice && h('div', { className: 'dsc-notice', role: 'status' }, notice),
        content),
        h('div', { className: 'dsc-foot' }, t('outbound'))));
    }

    return {
      inject: ['slots', 'locale', 'connection', 'inputTriggers', 'sessions', 'conversation', 'theme'],
      apply(ctx) {
        ctx.effect(() => ctx.locale.register(NS, 'zh', DICTS.zh));
        ctx.effect(() => ctx.locale.register(NS, 'en', DICTS.en));
        const t = ctx.locale.bind(NS);
        ctx.effect(() => ctx.inputTriggers.registerSource(sourceFor(t)));
        ctx.effect(() => ctx.inputTriggers.registerSource(generatedExpertReferenceSource(ctx, t)));
        const uiConversation = ctx.get?.('uiConversation') as UiConversationCapability | undefined;
        if (uiConversation?.userText) {
          const subscribePresentation = expertPresentationSubscriptions(ctx);
          function GeneratedExpertUserTextReference({ node, raw }: { readonly node: GeneratedExpertUserTextNode; readonly raw: string }): ReactTypes.ReactElement {
            const [presentation, setPresentation] = useState<GeneratedExpertPresentationState>({ status: 'loading' });
            useEffect(() => subscribePresentation(node.data.name, node.data.revision, setPresentation),
              [node.data.name, node.data.revision]);
            const unavailable = presentation.status === 'unavailable';
            const displayName = 'displayName' in presentation ? presentation.displayName : '';
            const label = presentation.status === 'loading' ? t('newExpertPlaceholder')
              : unavailable ? raw
                : t('newExpertSelected').replace('{name}', displayName)
                  + (presentation.status === 'updated' ? t('newExpertUpdated') : '');
            const title = unavailable ? `${t('newExpertUnreadable')}\n${raw}` : raw;
            return h('span', { className: 'dsc-generated-expert-reference' },
              h('span', { className: 'dsc-generated-expert-visual' },
                h(ExpertReferenceChip, { label, title }),
                unavailable && h('span', { className: 'dsc-generated-expert-state' }, t('newExpertUnreadable'))),
              // Selection/copy exposes the Session Log spelling, never the friendly label.
              h('span', { className: 'dsc-generated-expert-copy-source', 'aria-hidden': true }, raw));
          }
          try {
            ctx.slots.inject('conversation.user.text.node', () => ctx.slots.register({
              name: 'conversation.user.text.node', key: 'dshConnectExpert', priority: 100, locale: NS,
            }, GeneratedExpertUserTextReference));
            ctx.effect(() => uiConversation.userText!.register(generatedExpertUserTextRule));
          } catch { /* Optional presentation capability: old Hosts keep native text rendering. */ }
        }
        const style = document.createElement('style');
        style.textContent = CSS;
        document.head.appendChild(style);
        ctx.effect(() => () => style.remove());
        function Root({ useTheme }: { readonly useTheme: UseTheme }): ReactTypes.ReactElement {
          const colorScheme = useTheme(snapshot => snapshot.active.colorScheme);
          const [, revision] = useState(0);
          useEffect(() => ctx.locale.subscribe(() => revision((value) => value + 1)), []);
          return h(Connector, { ctx, t, colorScheme });
        }
        function SessionRoot({ sessionId, useTheme }: { readonly sessionId: string; readonly useTheme: UseTheme }): ReactTypes.ReactElement | null {
          const colorScheme = useTheme(snapshot => snapshot.active.colorScheme);
          return h(SessionApprovalDock, { key: sessionId, ctx, t, sessionId, colorScheme });
        }
        function ExpertWarningRoot({ sessionId }: { readonly sessionId: string }): ReactTypes.ReactElement | null {
          return h(ExpertSessionWarning, { key: sessionId, ctx, t, sessionId });
        }
        function GeneratedExpertQuickPickRoot({ sessionId, useInput, inputActions }: { readonly sessionId: string;
          readonly useInput: <T>(select: (state: CandidateInput) => T) => T;
          readonly inputActions: NewExpertInputActions }): ReactTypes.ReactElement {
          return h(GeneratedExpertQuickPick, { key: sessionId, ctx, t, sessionId, useInput, inputActions });
        }
        ctx.slots.inject('conversation.input.left', () => ctx.slots.register({
          name: 'conversation.input.left', id: 'dsh-connect-generated-expert-picker', order: 4, locale: NS,
        }, GeneratedExpertQuickPickRoot));
        function ExpertRecoveryRoot({ sessionId }: { readonly sessionId: string }): ReactTypes.ReactElement | null {
          return h(ExpertRecovery, { key: sessionId, ctx, t, sessionId });
        }
        function ExpertRejectedRoot({ sessionId }: { readonly sessionId: string }): ReactTypes.ReactElement | null {
          return h(ExpertInvocationNotice, { key: sessionId, ctx, t, sessionId });
        }
        ctx.slots.inject('conversation.input.dock', () => ctx.slots.register({
          name: 'conversation.input.dock', id: 'dsh-connect-expert-rejected', order: 3, locale: NS,
        }, ExpertRejectedRoot));
        ctx.slots.inject('conversation.input.dock', () => ctx.slots.register({
          name: 'conversation.input.dock', id: 'dsh-connect-expert-recovery', order: 4, locale: NS,
        }, ExpertRecoveryRoot));
        ctx.slots.inject('conversation.input.dock', () => ctx.slots.register({
          name: 'conversation.input.dock', id: 'dsh-connect-expert-warning', order: 6, locale: NS,
        }, ExpertWarningRoot));
        ctx.slots.inject('conversation.input.dock', () => ctx.slots.register({
          name: 'conversation.input.dock', id: 'dsh-connect-approval', order: 5, locale: NS,
        }, SessionRoot));
        ctx.slots.inject('sidebar.panellist', () => ctx.slots.register({
          name: 'sidebar.panellist', id: PANEL, order: 6, label: () => t('appName'), locale: NS,
        }, Icon));
        ctx.slots.inject('main', () => ctx.slots.register({ name: 'main', key: PANEL, locale: NS }, Root));
      },
    };
  },
});

/** Order-insensitive comparison so reordered grants are not "dirty". */
function sameSet(left: readonly string[], right: readonly string[]): boolean {
  return left.length === right.length && left.every((value) => right.includes(value));
}

function describeError(reason: unknown): string {
  if (typeof reason === 'object' && reason !== null) {
    const code = 'code' in reason && typeof reason.code === 'string' ? `${reason.code}: ` : '';
    const message = reason instanceof Error
      ? reason.message
      : 'message' in reason && typeof reason.message === 'string' ? reason.message : String(reason);
    return `${code}${message}`;
  }
  return String(reason);
}

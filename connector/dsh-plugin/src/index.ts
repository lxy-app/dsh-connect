import { homedir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { HostContext, Peer, RpcResult } from './host-api.js';
import type {
  ConnectorStatus,
  PairingCompletion,
  PublicChallenge,
  WorkspaceGrants,
  WorkspaceInfo,
} from './types.js';
import { errorCode, errorMessage } from './types.js';
import { FileStateStore } from './lib/file-state-store.js';
import { registerConnectorRpc } from './lib/host-rpc.js';
import type { StartPairingInput } from './lib/pairing.js';
import { ProtocolError, protocolError } from './lib/request-cache.js';
import type { InteractionRespondParams } from './lib/interaction-bridge.js';
import { ConnectorRuntime } from './lib/runtime.js';
import { normalizeServerUrl, normalizeSettings } from './lib/settings.js';
import { ExpertRuntime } from './lib/experts/runtime.js';
import { expertLocalRpc } from './lib/experts/local-rpc.js';
import { listLocalAssets } from './lib/asset-inventory.js';
import { ExpertCreationFiles, type ExpertAvatarInput } from './lib/expert-creation-files.js';
import { prepareExpertAvatar } from './lib/expert-avatar-codec.js';
import { defaultExpertAvatar } from './lib/expert-avatar-default.js';
import { ExpertGenerationJobs, type GenerationServices } from './lib/expert-generation-jobs.js';
import { GeneratedExpertSkillProvider, generatedExpertSkillName, type GeneratedExpertSkillControl } from './lib/generated-expert-skill-provider.js';
import { generatedExpertPromptVerdict, type GeneratedExpertRejection } from './lib/generated-expert-prompt-guard.js';
import { GeneratedExpertPresentation } from './lib/generated-expert-presentation.js';
import { GeneratedExpertTitleFallback } from './lib/generated-expert-title-fallback.js';
import { BuiltinExpertAvatars } from './lib/builtin-expert-avatars.js';
import type { GeneratedExpertService } from './lib/host-session-adapter.js';
import { workspaceMainDirectory } from './lib/workspace-directory.js';

export const name = 'dsh-connect-connector';
export const inject = [
  'sessionController', 'sessionQuery', 'llm', 'workspaceRegistry', 'connection', 'webServer', 'workspaceFiles', 'attachments', 'fileUploads',
  'modelController', 'commands', 'sessionProjections', 'storageDomain', 'sessions', 'agents', 'systemPrompt', 'tools', 'agentDefaultModel', 'skills', 'workingDirectory',
];

const VERSION = '0.4.1';

export interface StartPairingRequest extends StartPairingInput {
  readonly serverUrl: string;
}

export interface UpdateSettingsRequest {
  readonly serverUrl: string;
  readonly deviceName: string;
  readonly confirmServerChange?: boolean;
}

export interface ConnectorApi {
  updateSettings(input: UpdateSettingsRequest): Promise<ConnectorStatus>;
  startPairing(input: StartPairingRequest): Promise<PublicChallenge>;
  authorize(grants: WorkspaceGrants): Promise<PairingCompletion>;
  cancelPairing(): void;
  connect(): Promise<void>;
  disconnect(): void;
  listWorkspaces(): WorkspaceInfo[];
  updateGrants(grants: WorkspaceGrants): Promise<unknown>;
  status(): Promise<ConnectorStatus>;
}

interface TakeoverRequest {
  readonly interactionId: string;
}

function takeoverRequest(input: unknown): TakeoverRequest {
  if (typeof input !== 'object' || input === null || Array.isArray(input)
    || Object.keys(input).length !== 1 || !Object.hasOwn(input, 'interactionId')
    || typeof (input as { interactionId: unknown }).interactionId !== 'string') {
    throw protocolError('invalid_request', 'A single interactionId is required');
  }
  const interactionId = (input as { interactionId: string }).interactionId;
  if (!/^int_[0-9a-f-]{36}$/.test(interactionId)) {
    throw protocolError('invalid_request', 'A valid interactionId is required');
  }
  return { interactionId };
}

function desktopDecisionRequest(input: unknown): InteractionRespondParams {
  if (typeof input !== 'object' || input === null || Array.isArray(input)) {
    throw protocolError('invalid_request', 'A pending interaction and explicit answer are required');
  }
  const record = input as Record<string, unknown>;
  const { interactionId } = takeoverRequest({ interactionId: record.interactionId });
  if (record.kind === 'approval'
    && Object.keys(record).sort().join(',') === 'decision,interactionId,kind'
    && (record.decision === 'allow-once' || record.decision === 'reject')) {
    return { interactionId, kind: 'approval', decision: record.decision };
  }
  if (record.kind === 'question' && Object.keys(record).sort().join(',') === 'answers,interactionId,kind'
    && Array.isArray(record.answers) && record.answers.length <= 8
    && record.answers.every((item: unknown) => typeof item === 'object' && item !== null && !Array.isArray(item)
      && Object.keys(item).every((key) => ['id', 'selected', 'custom'].includes(key))
      && typeof (item as { id?: unknown }).id === 'string'
      && Array.isArray((item as { selected?: unknown }).selected)
      && ((item as { selected: unknown[] }).selected).every((value) => typeof value === 'string')
      && ((item as { custom?: unknown }).custom === undefined || typeof (item as { custom?: unknown }).custom === 'string'))) {
    return { interactionId, kind: 'question', answers: record.answers as InteractionRespondParams['answers'] };
  }
  throw protocolError('invalid_request', 'A valid explicit approval or question answer is required');
}

/** Owner-only local RPC; remote peers cannot read or decide desktop interactions. */
export function localInteractionRpc(
  endpoint: 'interaction.pending' | 'interaction.takeover' | 'interaction.decide',
  payload: unknown,
  peer: Peer,
  runtime: Pick<ConnectorRuntime, 'pendingForDesktop' | 'takeover' | 'decideOnDesktop'> | null,
): RpcResult {
  if (peer.principal.kind !== 'owner') {
    return failure('remote-access/denied', 'Owner peer required', { endpoint });
  }
  if (endpoint === 'interaction.pending') return success(runtime?.pendingForDesktop() ?? []);
  if (endpoint === 'interaction.decide') {
    const request = desktopDecisionRequest(payload);
    if (!runtime) throw protocolError('interaction_not_found', 'This interaction is no longer pending');
    return success(runtime.decideOnDesktop(request));
  }
  const { interactionId } = takeoverRequest(payload);
  if (!runtime?.takeover(interactionId)) {
    throw protocolError('interaction_not_found', 'This interaction is no longer awaiting a phone decision');
  }
  return success({ accepted: true, interactionId });
}

function creationPayload(input: unknown, requiredKeys: readonly string[], optionalKeys: readonly string[] = []): Record<string, unknown> {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw protocolError('invalid_request', 'Unexpected AI expert request fields');
  }
  const keys = Object.keys(input);
  const allowed = new Set([...requiredKeys, ...optionalKeys]);
  if (requiredKeys.some((key) => !Object.hasOwn(input, key)) || keys.some((key) => !allowed.has(key))) {
    throw protocolError('invalid_request', 'Unexpected AI expert request fields');
  }
  return input as Record<string, unknown>;
}

const CREATION_RPC_ERROR_CODES = new Set([
  'invalid_request', 'model_unavailable', 'method_not_supported', 'payload_too_large',
  'request_in_flight', 'idempotency_conflict', 'not_found', 'outcome_unknown',
]);

/** The only pre-send invocation verdicts the browser may distinguish; everything else is unavailable. */
const INVOCATION_CHECK_CODES = new Set(['invalid_request', 'expert_changed', 'expert_unavailable']);

const EXPERT_NAME = /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/;
const EXPERT_REVISION = /^[a-f0-9]{64}$/;
const EXPERT_REVISION_PREFIX = /^[a-f0-9]{12}$/;

function invocationSessionId(value: unknown): string {
  if (typeof value !== 'string' || value.length === 0 || value.length > 200) {
    throw protocolError('invalid_request', 'A sessionId is required');
  }
  return value;
}

function creationRpcFailure(error: unknown): { code: string; message: string } {
  if (error instanceof ProtocolError && CREATION_RPC_ERROR_CODES.has(error.code)) {
    return { code: error.code, message: error.message };
  }
  return { code: 'generation_failed', message: 'Expert creation request failed' };
}

async function readCreationModelCatalog(ctx: HostContext) {
  try {
    return await ctx.modelController.catalog();
  } catch {
    throw protocolError('model_unavailable', 'Available DSH models could not be read');
  }
}

/** Host entry. Pairing/authorization are explicit calls from the desktop RPC panel. */
export function apply(ctx: HostContext): void {
  const store = new FileStateStore(
    process.env.DSH_CONNECT_STATE_FILE ?? join(homedir(), '.dsh-connect', 'connector.json'),
  );
  const logger = ctx.logger ?? console;
  const expertRuntime = new ExpertRuntime(ctx, ctx.workspaceRegistry);
  const creationFiles = new ExpertCreationFiles(join(process.env.DSH_HOME ?? join(homedir(), '.dsh'), 'dsh-connect', 'generated-experts'));
  const builtinAvatars = new BuiltinExpertAvatars(process.env.DSH_CONNECT_EXPERT_AVATAR_ROOT
    ?? fileURLToPath(new URL('../assets/expert-avatars/v1/', import.meta.url)));
  const expertPresentation = new GeneratedExpertPresentation(creationFiles);
  ctx.effect(() => () => expertPresentation.dispose(), 'dsh-connect: release generated expert presentation cache');
  // Latest model-boundary refusal per Session; the browser dock reads it to explain a blocked expert message.
  const invocationRejections = new Map<string, { readonly reason: GeneratedExpertRejection; readonly at: number }>();
  const rememberRejection = (sessionId: string, reason: GeneratedExpertRejection): void => {
    invocationRejections.delete(sessionId);
    invocationRejections.set(sessionId, { reason, at: Date.now() });
    while (invocationRejections.size > 64) {
      const oldest = invocationRejections.keys().next().value;
      if (oldest === undefined) break;
      invocationRejections.delete(oldest);
    }
  };
  let generatedExpertsImpl: GeneratedExpertService | undefined;
  const generatedExpertService: GeneratedExpertService = {
    async list(workspaceId, signal) {
      if (!generatedExpertsImpl) throw protocolError('expert_unavailable', 'Expert invocation is unavailable on this Host');
      return generatedExpertsImpl.list(workspaceId, signal);
    },
    async check(name, revision, signal) {
      if (!generatedExpertsImpl) throw protocolError('expert_unavailable', 'Expert invocation is unavailable on this Host');
      return generatedExpertsImpl.check(name, revision, signal);
    },
    rejection: (sessionId) => invocationRejections.get(sessionId) ?? null,
  };
  let creationJobs: ExpertGenerationJobs | null = null;
  const getCreationJobs = (): ExpertGenerationJobs => {
    if (creationJobs) return creationJobs;
    const agents: unknown = ctx.get?.('agents');
    const defaultModel: unknown = ctx.get?.('agentDefaultModel');
    if (!agents || typeof (agents as { create?: unknown }).create !== 'function'
      || !defaultModel || typeof (defaultModel as { currentSelection?: unknown }).currentSelection !== 'function') {
      throw protocolError('method_not_supported', 'Expert AI creation requires Agent and default model services');
    }
    creationJobs = new ExpertGenerationJobs({ agents, defaultModel,
      sessionExists: async (sessionId: string): Promise<boolean> =>
        (await ctx.sessionController.projections({ sessionId }, new AbortController().signal)) !== null,
    } as GenerationServices);
    return creationJobs;
  };
  const resolveAvatarDraft = async (value: unknown): Promise<ExpertAvatarInput | null> => {
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
      throw protocolError('invalid_request', 'Invalid expert avatar selection');
    }
    const draft = value as Record<string, unknown>;
    const keys = Object.keys(draft).sort().join(',');
    if (draft.source === 'default') {
      if (keys !== 'revision,source' || typeof draft.revision !== 'string'
        || draft.revision.length === 0 || draft.revision.length > 128) {
        throw protocolError('invalid_request', 'Invalid default expert avatar selection');
      }
      return null;
    }
    if (draft.source !== 'builtin' || keys !== 'assetId,revision,source'
      || typeof draft.assetId !== 'string' || typeof draft.revision !== 'string'
      || draft.revision.length === 0 || draft.revision.length > 128) {
      throw protocolError('invalid_request', 'Invalid built-in expert avatar selection');
    }
    // Re-read authoritative bytes at confirmation time; the preview revision is only a CAS token.
    const input = await builtinAvatars.input(draft.assetId);
    if (prepareExpertAvatar(input).metadata.revision !== draft.revision) {
      throw protocolError('conflict', 'Avatar changed since preview');
    }
    return input;
  };
  const environmentServerUrl = process.env.DSH_CONNECT_URL ?? process.env.DSH_CONNECT_SERVER_URL;
  const recordHostStage = (stage: string, extra: Readonly<Record<string, unknown>> = {}): void => {
    void store.setMany({
      hostApplyStage: stage,
      hostPid: process.pid,
      hostUpdatedAt: new Date().toISOString(),
      ...extra,
    }).catch((error: unknown) => logger.warn?.('DSH Connect diagnostic write failed', error));
  };
  recordHostStage('apply-started');
  let runtime: ConnectorRuntime | null = null;
  let disposed = false;

  const stopRuntime = (): void => {
    runtime?.stop();
    runtime = null;
  };

  const makeRuntime = (serverUrl: string): ConnectorRuntime => {
    if (disposed) throw protocolError('connector_stopped', 'Connector has been disposed');
    stopRuntime();
    runtime = new ConnectorRuntime({
      ctx,
      store,
      serverUrl: normalizeServerUrl(serverUrl),
      connectorVersion: VERSION,
      logger,
      experts: expertRuntime,
      expertPresentation,
      generatedExperts: generatedExpertService,
    });
    return runtime;
  };

  const ready = (async (): Promise<void> => {
    try {
      const serverUrl = await store.get('serverUrl') ?? environmentServerUrl;
      if (serverUrl && !disposed) {
        const starting = makeRuntime(serverUrl);
        await starting.start();
        if (disposed) starting.stop();
      }
    } catch (error) {
      // Keep recovery APIs usable even if persisted state or auto-start fails.
      logger.warn?.('DSH Connect auto-start failed', error);
    }
  })();

  const api: ConnectorApi = {
    async updateSettings(input) {
      await ready;
      const settings = normalizeSettings(input);
      const [storedServerUrl, deviceId] = await Promise.all([
        store.get('serverUrl'),
        store.get('deviceId'),
      ]);
      const currentServerUrl = storedServerUrl ?? environmentServerUrl ?? null;
      let normalizedCurrent = currentServerUrl;
      if (currentServerUrl) {
        try { normalizedCurrent = normalizeServerUrl(currentServerUrl); } catch { /* Replaced by the next valid setting. */ }
      }
      const serverChanged = normalizedCurrent !== settings.serverUrl;
      if (serverChanged && deviceId && !input.confirmServerChange) {
        throw protocolError(
          'server_change_requires_pairing',
          'Changing the Server requires confirmation and desktop re-pairing',
        );
      }
      if (serverChanged) {
        stopRuntime();
        await store.setMany({
          deviceId: null,
          deviceToken: null,
          fingerprint: null,
          workspaces: null,
          scopes: null,
          pendingPairing: null,
        });
      }
      await store.setMany({ serverUrl: settings.serverUrl, deviceName: settings.deviceName });
      return api.status();
    },

    async startPairing({ serverUrl, pairingCode, deviceName }) {
      await ready;
      const settings = normalizeSettings({ serverUrl, deviceName });
      stopRuntime();
      // Credentials are scoped to one Server and are never presented to another.
      await store.setMany({
        deviceId: null,
        deviceName: settings.deviceName,
        deviceToken: null,
        fingerprint: null,
        workspaces: null,
        scopes: null,
        pendingPairing: null,
        serverUrl: settings.serverUrl,
      });
      return makeRuntime(settings.serverUrl).pairing.startPairing({ pairingCode, deviceName: settings.deviceName });
    },

    async authorize(grants) {
      await ready;
      if (!runtime) throw protocolError('invalid_pairing_state', 'Start desktop pairing first');
      const deviceId = runtime.pairing.publicChallenge()?.deviceId ?? 'unknown';
      logger.info?.(`DSH Connect pair.authorize started device=${deviceId} workspaceCount=${grants.workspaces.length} scopeCount=${grants.scopes.length}`);
      const result = await runtime.authorize(grants);
      logger.info?.(`DSH Connect pair.authorize completed device=${result.deviceId}`);
      return result;
    },

    cancelPairing() {
      runtime?.pairing.cancel();
    },

    async connect() {
      await ready;
      const serverUrl = await store.get('serverUrl') ?? environmentServerUrl;
      if (!serverUrl) throw protocolError('not_paired', 'Configure a Server and pair this desktop first');
      const current = runtime ?? makeRuntime(serverUrl);
      await current.start();
    },

    disconnect() {
      runtime?.stop();
    },

    listWorkspaces() {
      return ctx.workspaceRegistry.list().map((workspace) => ({
        id: workspace.id,
        path: workspaceMainDirectory(ctx.workspaceRegistry, workspace),
        title: workspace.title,
        sessionIds: [...workspace.sessionIds],
        createdAt: workspace.createdAt,
        updatedAt: workspace.updatedAt,
      }));
    },

    async updateGrants(grants) {
      await ready;
      if (!runtime) throw protocolError('not_paired', 'Pair this desktop before updating grants');
      return runtime.updateGrants(grants);
    },

    async status() {
      await ready;
      const storedServerUrl = await store.get('serverUrl');
      return {
        connectorVersion: VERSION,
        serverUrl: storedServerUrl ?? environmentServerUrl ?? null,
        configSource: storedServerUrl ? 'ui' : environmentServerUrl ? 'environment' : 'default',
        deviceId: await store.get('deviceId') ?? null,
        deviceName: await store.get('deviceName') ?? null,
        fingerprint: await store.get('fingerprint') ?? null,
        workspaces: await store.get('workspaces') ?? [],
        scopes: await store.get('scopes') ?? [],
        pairingState: runtime?.pairing.state ?? 'disconnected',
        connected: runtime?.transport.connected ?? false,
        challenge: runtime?.pairing.publicChallenge() ?? null,
        sessionListDiagnostics: runtime?.sessionListDiagnostics() ?? [],
      };
    },
  };

  try {
    recordHostStage('providing-service');
    ctx.provide('dshConnectConnector', api);
    // New generated experts use a separate user-invocable Skill namespace; legacy ExpertRef stays untouched.
    const skillService: unknown = ctx.get?.('skills');
    const registry = skillService as { registerProvider?: (factory: (control: GeneratedExpertSkillControl) => GeneratedExpertSkillProvider) => () => void;
      get?: (name: string, options: { scope?: object; cwd?: string; signal?: AbortSignal }) => Promise<{ provider: string } | undefined> } | undefined;
    const resolvable = typeof registry?.registerProvider === 'function' && typeof registry.get === 'function';
    let provider: GeneratedExpertSkillProvider | undefined;
    if (resolvable) {
      ctx.effect(() => registry.registerProvider!((control) => {
        provider = new GeneratedExpertSkillProvider(creationFiles, control);
        return provider;
      }), 'dsh-connect: generated expert skills');
      ctx.effect(() => creationFiles.subscribe(() => provider?.refresh()), 'dsh-connect: refresh generated experts');
    }
    // The model-boundary guard is registered whenever this plugin can listen, even without a Skill
    // registry: an unregistered guard would let an unavailable expert run as the ordinary assistant.
    // It is prepended so its `next()` answer already carries DSH's own skill injections, which the
    // verdict requires before the step may reach the model.
    const guardReady = typeof ctx.on === 'function';
    const titleFallback = new GeneratedExpertTitleFallback(expertPresentation,
      (message, error) => logger.warn?.(message, error));
    if (guardReady) {
      ctx.effect(() => {
        const off = ctx.on!('session/event', titleFallback.handle as never);
        return () => {
          off();
          titleFallback.dispose();
        };
      }, 'dsh-connect: readable generated expert fallback titles');
      const workingDirectory = ctx.get?.('workingDirectory') as { get?: (session: object) => string } | undefined;
      ctx.effect(() => ctx.on!('agent/pre-step', (async (payload: { agent: { id?: string; session?: { id?: string; header?: { cwd?: string } } };
        messages: readonly unknown[]; signal: AbortSignal }, next: () => Promise<{ kind: 'reject' | 'enter'; messages?: readonly unknown[] }>) => {
        const decision = await next();
        if (decision.kind !== 'enter') return decision;
        const session = payload.agent.session;
        const cwd = session ? workingDirectory?.get?.(session) ?? session.header?.cwd : undefined;
        const verdict = await generatedExpertPromptVerdict(decision.messages as never, resolvable
          ? (name) => registry.get!(name, { scope: payload.agent, cwd, signal: payload.signal })
          : async () => undefined);
        const sessionId = session?.id ?? payload.agent.id;
        if (!verdict.allowed) {
          // A cancelled step is not a refusal the user needs explained.
          if (sessionId !== undefined && !payload.signal.aborted) rememberRejection(sessionId, verdict.reason);
          return { kind: 'reject' };
        }
        // A later accepted invocation retires the explanation of an earlier refusal.
        if (verdict.invoked !== undefined && sessionId !== undefined) invocationRejections.delete(sessionId);
        return decision;
      }) as never, { prepend: true }), 'dsh-connect: reject unavailable generated expert commands');
    }
    // Pre-send check for the browser codec: the exact revision must still exist AND this Host must be
    // able to run it, so an unavailable expert keeps the draft and attachments instead of being accepted
    // and blocked at the model boundary.
    const checkInvocation = async (name: string, revision: string, signal: AbortSignal): Promise<{ revision: string }> => {
      let detail: { revision: string };
      try { detail = await creationFiles.detail(name); }
      catch { throw protocolError('expert_unavailable', 'Expert is no longer available'); }
      if (detail.revision !== revision) throw protocolError('expert_changed', 'Expert revision has changed');
      if (!guardReady || !resolvable) throw protocolError('expert_unavailable', 'Expert invocation is unavailable on this Host');
      let resolved: { readonly provider: string } | undefined;
      try { resolved = await registry.get!(generatedExpertSkillName(name, revision), { signal }); }
      catch { throw protocolError('expert_unavailable', 'Expert invocation could not be resolved'); }
      if (resolved?.provider !== 'dsh-connect-generated-experts') {
        throw protocolError('expert_unavailable', 'Expert invocation is not registered');
      }
      return { revision: detail.revision };
    };
    generatedExpertsImpl = {
      async list(_workspaceId, signal) {
        if (!guardReady || !resolvable) {
          throw protocolError('expert_unavailable', 'Expert invocation is unavailable on this Host');
        }
        signal.throwIfAborted();
        try {
          const inventory = await creationFiles.inventory();
          signal.throwIfAborted();
          return {
            experts: inventory.items.map((item) => ({
              name: item.name,
              displayName: item.displayName,
              description: item.description,
              profession: item.profession,
              revision: item.revision,
              command: `/${generatedExpertSkillName(item.name, item.revision)}`,
            })),
            unavailableCount: inventory.unavailable.length,
          };
        } catch (error) {
          if (signal.aborted) throw signal.reason;
          throw protocolError('expert_unavailable', 'Local experts could not be read');
        }
      },
      check: checkInvocation,
      rejection: (sessionId) => invocationRejections.get(sessionId) ?? null,
    };
    recordHostStage('registering-rpc');
    registerConnectorRpc(ctx, async (endpoint, payload, _signal, peer): Promise<RpcResult> => {
      if (peer.principal.kind !== 'owner') {
        return failure('remote-access/denied', 'Owner peer required', { endpoint });
      }
      try {
        switch (endpoint) {
          case 'status.get': return success(await api.status());
          case 'workspace.list': return success(api.listWorkspaces());
          case 'settings.update': return success(await api.updateSettings(payload as UpdateSettingsRequest));
          case 'pair.start': return success(await api.startPairing(payload as StartPairingRequest));
          case 'pair.authorize': return success(await api.authorize(payload as WorkspaceGrants));
          case 'pair.updateGrants': return success(await api.updateGrants(payload as WorkspaceGrants));
          case 'pair.cancel': return success(api.cancelPairing());
          case 'connection.connect': return success(await api.connect());
          case 'connection.disconnect': return success(api.disconnect());
          case 'interaction.pending':
          case 'interaction.decide':
          case 'interaction.takeover': return localInteractionRpc(endpoint, payload, peer, runtime);
          case 'expert.creation.model': {
            creationPayload(payload ?? {}, []);
            const catalog = await readCreationModelCatalog(ctx);
            const options = catalog.groups.flatMap((group) => group.models.map((model) => ({
              provider: group.id, providerName: group.name, model: model.id, modelName: model.name, available: true,
            })));
            const defaultAvailable = options.some((option) => option.provider === catalog.default.provider
              && option.model === catalog.default.model);
            return success({
              default: catalog.default,
              options: defaultAvailable ? options : [{ provider: catalog.default.provider, providerName: catalog.default.provider,
                model: catalog.default.model, modelName: catalog.default.model, available: false }, ...options],
              unavailableProviders: catalog.failures.map(({ id, name }) => ({ id, name })),
            });
          }
          case 'expert.creation.start': {
            const input = creationPayload(payload, ['requestId', 'description', 'provider', 'model']);
            if (typeof input.provider !== 'string' || typeof input.model !== 'string') {
              throw protocolError('invalid_request', 'Explicit model selection required');
            }
            const catalog = await readCreationModelCatalog(ctx);
            const available = catalog.groups.some((group) => group.id === input.provider
              && group.models.some((model) => model.id === input.model));
            if (!available) throw protocolError('model_unavailable', 'Selected model is no longer available');
            const selection = catalog.default.provider === input.provider && catalog.default.model === input.model
              ? catalog.default : { provider: input.provider, model: input.model };
            return success(getCreationJobs().start('owner', input.requestId as string, input.description as string, selection));
          }
          case 'expert.creation.status': {
            const input = creationPayload(payload, ['jobId']);
            if (typeof input.jobId !== 'string' || input.jobId.length > 160) throw protocolError('invalid_request', 'Valid jobId required');
            return success(getCreationJobs().status('owner', input.jobId));
          }
          case 'expert.creation.save': {
            const input = creationPayload(payload, ['pluginJson', 'agentMd'], ['avatar']);
            const avatar = Object.hasOwn(input, 'avatar') ? await resolveAvatarDraft(input.avatar) : undefined;
            const saved = await creationFiles.create(input.pluginJson, input.agentMd, avatar);
            const detail = await creationFiles.detail(saved.name);
            return success({ name: saved.name, displayName: saved.displayName,
              description: saved.description, profession: saved.profession,
              avatar: detail.avatar, defaultAvatar: detail.defaultAvatar });
          }
          case 'expert.presentation.get': {
            const input = creationPayload(payload, ['name', 'revision']);
            if (typeof input.name !== 'string' || input.name.length > 64 || !EXPERT_NAME.test(input.name)
              || typeof input.revision !== 'string' || !EXPERT_REVISION_PREFIX.test(input.revision)) {
              throw protocolError('invalid_request', 'Valid expert name and revision prefix required');
            }
            return success(await expertPresentation.display(input.name, input.revision));
          }
          case 'expert.avatar.default.get': {
            const input = creationPayload(payload, ['name', 'displayName']);
            if (typeof input.name !== 'string' || input.name.length > 64 || !EXPERT_NAME.test(input.name)
              || typeof input.displayName !== 'string' || input.displayName.length > 128
              || Buffer.byteLength(input.displayName, 'utf8') > 128 || !input.displayName.trim()
              || /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(input.displayName)) {
              throw protocolError('invalid_request', 'Valid expert name and displayName required');
            }
            return success(defaultExpertAvatar(input.name, input.displayName.trim()));
          }
          case 'expert.avatar.get': {
            const input = creationPayload(payload, ['name']);
            if (typeof input.name !== 'string' || input.name.length > 64 || !EXPERT_NAME.test(input.name)) {
              throw protocolError('invalid_request', 'Valid expert name required');
            }
            try { return success(await creationFiles.avatar(input.name)); }
            catch { throw protocolError('not_found', 'Expert avatar is unavailable'); }
          }
          case 'expert.avatar.builtin.list': {
            creationPayload(payload ?? {}, []);
            try { return success(await builtinAvatars.catalog()); }
            catch { throw protocolError('avatar_unavailable', 'Built-in avatar library is unavailable'); }
          }
          case 'expert.creation.get': {
            const input = creationPayload(payload, ['name']);
            if (typeof input.name !== 'string') throw protocolError('invalid_request', 'Expert name required');
            return success(await creationFiles.detail(input.name));
          }
          case 'expert.creation.update': {
            const input = creationPayload(payload, ['name', 'expectedRevision', 'pluginJson', 'agentMd'],
              ['avatar', 'expectedAvatarRevision']);
            if (typeof input.name !== 'string' || typeof input.expectedRevision !== 'string') {
              throw protocolError('invalid_request', 'Expert identity and revision required');
            }
            const hasAvatar = Object.hasOwn(input, 'avatar');
            if (hasAvatar !== Object.hasOwn(input, 'expectedAvatarRevision')) {
              throw protocolError('invalid_request', 'Avatar and expectedAvatarRevision must be provided together');
            }
            let options: { avatar: ExpertAvatarInput | null; expectedAvatarRevision: string | null } | undefined;
            if (hasAvatar) {
              const expectedAvatarRevision = input.expectedAvatarRevision;
              if (expectedAvatarRevision !== null && (typeof expectedAvatarRevision !== 'string'
                || !EXPERT_REVISION.test(expectedAvatarRevision))) {
                throw protocolError('invalid_request', 'Valid expectedAvatarRevision required');
              }
              options = { avatar: await resolveAvatarDraft(input.avatar), expectedAvatarRevision };
            }
            const updated = await creationFiles.update(input.name, input.expectedRevision,
              input.pluginJson, input.agentMd, options);
            const detail = await creationFiles.detail(input.name);
            return success({ ...updated, avatar: detail.avatar, defaultAvatar: detail.defaultAvatar });
          }
          case 'expert.creation.list':
            creationPayload(payload ?? {}, []); return success(await creationFiles.inventory());
          case 'expert.invocation.check': {
            const input = creationPayload(payload, ['name', 'revision']);
            if (typeof input.name !== 'string' || input.name.length > 64 || !EXPERT_NAME.test(input.name)
              || typeof input.revision !== 'string' || !EXPERT_REVISION.test(input.revision)) {
              throw protocolError('invalid_request', 'Valid expert name and revision required');
            }
            return success(await checkInvocation(input.name, input.revision, _signal));
          }
          case 'expert.invocation.status': {
            const input = creationPayload(payload, ['sessionId']);
            const rejected = invocationRejections.get(invocationSessionId(input.sessionId));
            return success({ rejected: rejected === undefined ? null : { reason: rejected.reason, at: rejected.at } });
          }
          case 'expert.invocation.dismiss': {
            const input = creationPayload(payload, ['sessionId']);
            invocationRejections.delete(invocationSessionId(input.sessionId));
            return success({ dismissed: true });
          }
          case 'asset.local.list': {
            if (typeof payload !== 'object' || payload === null || Array.isArray(payload)
              || Object.keys(payload).length !== 1 || typeof (payload as { workspaceId?: unknown }).workspaceId !== 'string') {
              throw protocolError('invalid_request', 'A workspaceId is required');
            }
            return success(await listLocalAssets(ctx, (payload as { workspaceId: string }).workspaceId, _signal));
          }
          case 'expert.draft.list':
          case 'expert.session.get':
          case 'expert.session.reconcile':
            // Legacy Session facts and unresolved request IDs remain readable.
            return expertLocalRpc(endpoint, payload, peer, _signal, expertRuntime);
          case 'expert.draft.upsert':
          case 'expert.personal.save':
          case 'expert.draft.prepare':
          case 'expert.submission.submit':
          case 'expert.catalog.list':
          case 'expert.catalog.install':
          case 'expert.local.list':
          case 'expert.session.prompt':
          case 'expert.session.select':
          case 'expert.session.wake':
          case 'expert.session.reconcileMalformed':
            return failure('method_not_supported', 'legacy_expert_retired: use the new local Expert management');
          default: return failure('gateway/bad-request', `Unknown Connector endpoint: ${endpoint}`);
        }
      } catch (error) {
        if (endpoint === 'expert.creation.model' || endpoint === 'expert.creation.start' || endpoint === 'expert.creation.status') {
          const safe = creationRpcFailure(error);
          logger.warn?.(`DSH Connect RPC ${endpoint} failed code=${safe.code}`);
          return failure(safe.code, safe.message);
        }
        if (endpoint === 'expert.invocation.check') {
          // The pre-send verdict never leaks file, registry, or catalog detail to the browser.
          const code = error instanceof ProtocolError && INVOCATION_CHECK_CODES.has(error.code) ? error.code : 'expert_unavailable';
          logger.warn?.(`DSH Connect RPC ${endpoint} failed code=${code}`);
          return failure(code, 'Expert invocation check failed');
        }
        logger.warn?.(`DSH Connect RPC ${endpoint} failed code=${errorCode(error, 'gateway/internal')}: ${errorMessage(error, String(error))}`);
        return failure(errorCode(error, 'gateway/internal'), errorMessage(error, String(error)));
      }
    });
    recordHostStage('rpc-registered', {
      routeMatched: typeof ctx.webServer.match === 'function'
        ? Boolean(ctx.webServer.match('/dsh-connect/status.get'))
        : null,
    });
    ctx.effect(() => () => {
      disposed = true;
      stopRuntime();
      creationJobs?.dispose();
      void expertRuntime.dispose();
    }, 'dsh-connect: stop connector');
  } catch (error) {
    recordHostStage('apply-failed', {
      hostApplyError: error instanceof Error ? `${error.name}: ${error.message}\n${error.stack}` : String(error),
    });
    throw error;
  }
}

function success(value: unknown): RpcResult {
  return { ok: true, value: value ?? null };
}

function failure(code: string, message: string, details: object = {}): RpcResult {
  return { ok: false, error: { code, message, details } };
}

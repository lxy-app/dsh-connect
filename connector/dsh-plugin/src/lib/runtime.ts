import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import type { HostAttachmentsService, HostMessageFeedbackService, RuntimeHostContext, WorkspaceFilesService } from '../host-api.js';
import type { Logger, UnknownRecord, WorkspaceGrants, WorkspaceInfo } from '../types.js';
import { isRecord } from '../types.js';
import { CommandHandler } from './command-handler.js';
import type { FileStateStore } from './file-state-store.js';
import { HostSessionAdapter } from './host-session-adapter.js';
import type { AttachmentWiring, GeneratedExpertService } from './host-session-adapter.js';
import type { AttachmentByteReader, MessageAttachmentByteReader } from './attachment-fetch.js';
import { AttachmentDiagnostics } from './attachment-diagnostics.js';
import type { AttachmentDiagnosticEntry } from './attachment-diagnostics.js';
import { InteractionBridge } from './interaction-bridge.js';
import { PairingController } from './pairing.js';
import { protocolError } from './request-cache.js';
import { SessionListDiagnostics } from './session-list-diagnostics.js';
import { ConnectorTransport } from './transport.js';
import { WorkspacePolicy } from './workspace-policy.js';
import type { GeneratedExpertPresentation } from './generated-expert-presentation.js';
import { NativeSpeechBridge } from './native-speech.js';
import type { HostReadAloud, HostSpeechController } from '../host-api.js';
import { workspaceMainDirectory } from './workspace-directory.js';

export interface ConnectorRuntimeOptions {
  readonly ctx: RuntimeHostContext;
  readonly store: FileStateStore;
  readonly serverUrl: string;
  readonly connectorVersion: string;
  readonly logger?: Logger;
  readonly expertPresentation?: GeneratedExpertPresentation;
  readonly generatedExperts?: GeneratedExpertService;
}

/** Composes pairing, Host adaptation and the single outbound connection. */
export class ConnectorRuntime extends EventEmitter {
  readonly #ctx: RuntimeHostContext;
  readonly #store: FileStateStore;
  readonly #logger: Logger;
  readonly #serverUrl: string;
  readonly #expertPresentation: GeneratedExpertPresentation | undefined;
  readonly #generatedExperts: GeneratedExpertService | undefined;
  readonly #transport: ConnectorTransport;
  readonly #pairing: PairingController;
  readonly #policy = new WorkspacePolicy();
  readonly #sessionListDiagnostics = new SessionListDiagnostics();
  readonly #attachmentDiagnostics = new AttachmentDiagnostics();
  #host: HostSessionAdapter | null = null;
  #commands: CommandHandler | null = null;
  #speech: NativeSpeechBridge | null = null;
  #interactions: InteractionBridge | null = null;
  readonly #serverRequests = new Map<string, {
    resolve(value: unknown): void;
    reject(error: unknown): void;
    timer: NodeJS.Timeout;
  }>();

  constructor({ ctx, store, serverUrl, connectorVersion, logger = console, expertPresentation, generatedExperts }: ConnectorRuntimeOptions) {
    super();
    this.#ctx = ctx;
    this.#store = store;
    this.#logger = logger;
    this.#serverUrl = serverUrl;
    this.#expertPresentation = expertPresentation;
    this.#generatedExperts = generatedExperts;
    this.#transport = new ConnectorTransport({
      serverUrl,
      getDeviceToken: () => store.get('deviceToken'),
      logger,
    });
    this.#pairing = new PairingController({
      transport: this.#transport,
      store,
      connectorVersion,
    });
    this.#transport.on('message', (message: unknown) => {
      if (!isRecord(message)) return;
      if ((message.type === 'result' || message.type === 'error')
        && typeof message.requestId === 'string'
        && this.#serverRequests.has(message.requestId)) {
        this.#settleServerRequest(message);
        return;
      }
      if (message.type !== 'command') return;
      if (!this.#commands) {
        this.#transport.send({
          v: 1,
          type: 'error',
          requestId: message.requestId,
          error: { code: 'desktop_not_authorized', message: 'Desktop authorization is required', retryable: false },
        });
        return;
      }
      void this.#commands.handle(message).catch((error: unknown) => this.#logger.warn?.('Command handling failed', error));
    });
    this.#transport.on('disconnected', () => {
      // No remote decision can be delivered now: withdraw local phone ownership
      // and restore the native DSH answerer rather than waiting out the window.
      this.#interactions?.handoffAllToDesktop();
      // DSH remains the source of truth; clients follow a fresh snapshot.
      this.#host?.dispose();
      this.#speech?.dispose(protocolError('connector_offline', 'Server connection was lost', true));
      this.#commands?.dispose(protocolError('connector_offline', 'Server connection was lost', true));
      this.#rejectServerRequests(protocolError('connector_offline', 'Server connection was lost', true));
      this.emit('state', 'offline');
    });
    this.#transport.on('state', (state: unknown) => this.emit('state', state));
    this.#pairing.on('state', (state: unknown) => this.emit('state', state));
  }

  get pairing(): PairingController {
    return this.#pairing;
  }

  get transport(): ConnectorTransport {
    return this.#transport;
  }

  /** A bounded, owner-local summary with hashed request identity only. */
  sessionListDiagnostics(): ReturnType<SessionListDiagnostics['recent']> {
    return this.#sessionListDiagnostics.recent();
  }

  async start(): Promise<void> {
    const [deviceId, workspaces, scopes, deviceToken] = await Promise.all([
      this.#store.get('deviceId'),
      this.#store.get('workspaces'),
      this.#store.get('scopes'),
      this.#store.get('deviceToken'),
    ]);
    if (deviceId && workspaces && scopes) this.#configureHost({ deviceId, workspaces, scopes });
    if (deviceToken) await this.#transport.start();
  }

  async authorize(grants: WorkspaceGrants) {
    const deviceId = this.#pairing.challenge?.deviceId;
    if (!deviceId) throw protocolError('invalid_pairing_state', 'A Server challenge must be confirmed first');
    // Prepare Host before pair.complete closes the first-command race.
    this.#configureHost({ deviceId, ...grants });
    const result = await this.#pairing.authorize(grants);
    await this.#store.setMany({ workspaces: grants.workspaces, scopes: grants.scopes });
    if (result.deviceId !== deviceId) this.#configureHost({ deviceId: result.deviceId, ...grants });
    return result;
  }

  listWorkspaces(): WorkspaceInfo[] {
    return this.#ctx.workspaceRegistry.list().map((workspace) => ({
      id: workspace.id,
      path: workspaceMainDirectory(this.#ctx.workspaceRegistry, workspace),
      title: workspace.title,
      sessionIds: workspace.sessionIds,
      createdAt: workspace.createdAt,
      updatedAt: workspace.updatedAt,
    }));
  }

  stop(): void {
    this.#interactions?.dispose();
    this.#interactions = null;
    this.#host?.dispose();
    this.#speech?.dispose();
    this.#commands?.dispose();
    this.#rejectServerRequests(protocolError('connector_stopped', 'Connector stopped'));
    this.#transport.stop();
  }

  /** Whether any authorized phone can receive this approval, and Server TTL. */
  async interactionAudience(workspaceId: string): Promise<{ watching: boolean; ttlMs?: number; fixedApproval?: boolean }> {
    if (!this.#transport.connected) return { watching: false };
    const result = await this.#callServer('interaction.audience', { workspaceId }, 2_000);
    if (!isRecord(result)) return { watching: false };
    const ttlMs = result.ttlMs;
    return {
      watching: result.watching === true,
      ...(typeof ttlMs === 'number' ? { ttlMs } : {}),
      fixedApproval: result.fixedApproval === true,
    };
  }

  pendingForDesktop(): readonly {
    interactionId: string; kind: 'approval' | 'question'; sessionId: string;
    title: string; toolName?: string; reason?: string;
    questions?: readonly import('../host-api.js').AskUserQuestionItem[]; expiresAt: string;
  }[] {
    return this.#interactions?.pendingForDesktop() ?? [];
  }

  decideOnDesktop(params: import('./interaction-bridge.js').InteractionRespondParams): { readonly accepted: true; readonly interactionId: string } {
    if (!this.#interactions) throw protocolError('interaction_not_found', 'This interaction is no longer pending');
    return this.#interactions.decideOnDesktop(params);
  }

  takeover(interactionId: string): boolean {
    return this.#interactions?.takeover(interactionId) ?? false;
  }

  /**
   * Replaces this desktop's own grants without re-pairing. The Server already
   * knows this device; the panel's explicit confirmation is the user consent.
   */
  async updateGrants(grants: WorkspaceGrants): Promise<unknown> {
    const deviceId = await this.#store.get('deviceId');
    if (!deviceId) throw protocolError('not_paired', 'Pair this desktop before updating grants');
    // Validates the scope vocabulary before anything is persisted or sent.
    new WorkspacePolicy(grants);
    const result = await this.#callServer('pair.updateGrants', grants);
    await this.#store.setMany({ workspaces: grants.workspaces, scopes: grants.scopes });
    this.#configureHost({ deviceId, workspaces: grants.workspaces, scopes: grants.scopes });
    return result;
  }

  async #callServer(method: string, params: unknown = {}, timeoutMs = 8_000): Promise<unknown> {
    // A WebSocket used for pair.start is open but not authenticated. Never send
    // authenticated control methods until pair.complete has persisted the
    // device identity; older Servers reject the frame and disconnect the
    // pending challenge.
    const deviceId = await this.#store.get('deviceId');
    if (!deviceId) {
      throw protocolError('not_paired', 'Pair and authorize this desktop before using Connector control methods');
    }
    if (!this.#transport.connected) {
      throw protocolError('connector_offline', 'The desktop is not connected to DSH Connect Server', true);
    }
    const requestId = `creq_${randomUUID()}`;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.#serverRequests.delete(requestId);
        reject(protocolError('server_timeout', 'The Server did not answer the control request', true));
      }, timeoutMs);
      timer.unref();
      this.#serverRequests.set(requestId, { resolve, reject, timer });
      try {
        this.#transport.send({ v: 1, type: 'request', requestId, method, params });
      } catch (error) {
        clearTimeout(timer);
        this.#serverRequests.delete(requestId);
        reject(error);
      }
    });
  }

  #settleServerRequest(message: UnknownRecord): void {
    const requestId = String(message.requestId);
    const pending = this.#serverRequests.get(requestId);
    if (!pending) return;
    this.#serverRequests.delete(requestId);
    clearTimeout(pending.timer);
    if (message.type === 'error' && isRecord(message.error)) {
      const code = typeof message.error.code === 'string' ? message.error.code : 'server_error';
      const text = typeof message.error.message === 'string' ? message.error.message : 'Server rejected the control request';
      pending.reject(Object.assign(new Error(text), {
        code,
        retryable: message.error.retryable === true,
      }));
      return;
    }
    if (!('result' in message)) {
      pending.reject(protocolError('invalid_response', 'Server response did not include a result'));
      return;
    }
    pending.resolve(message.result);
  }

  #rejectServerRequests(error: unknown): void {
    for (const pending of this.#serverRequests.values()) {
      clearTimeout(pending.timer);
      pending.reject(error);
    }
    this.#serverRequests.clear();
  }

  /**
   * Connects the attachment pipeline to the Host service and the Server upload
   * endpoint. When the Host offers no workspace-files service the Connector
   * simply declares nothing, rather than reading bytes behind its back.
   */
  #attachmentWiring(): AttachmentWiring | undefined {
    const workspaceFiles = this.#ctx.workspaceFiles;
    if (!workspaceFiles) return undefined;
    const maxBytes = attachmentMaxBytes();
    return {
      maxBytes,
      readBytes: hostAttachmentByteReader(workspaceFiles),
      ...(this.#ctx.attachments ? { readMessage: hostMessageAttachmentReader(this.#ctx.attachments) } : {}),
      diagnostic: (diagnostic) => {
        const entry = this.#attachmentDiagnostics.record(diagnostic);
        const line = `DSH Connect attachment ${JSON.stringify(entry)}`;
        if (diagnostic.outcome === 'failed') this.#logger.warn?.(line);
        else this.#logger.info?.(line);
      },
      upload: async ({ attachmentId, sessionId, bytes, sha256, signal }) => {
        await this.#uploadAttachment({ attachmentId, sessionId, bytes, sha256, signal });
      },
    };
  }

  attachmentDiagnostics(): readonly AttachmentDiagnosticEntry[] {
    return this.#attachmentDiagnostics.recent();
  }

  async #uploadAttachment(input: {
    readonly attachmentId: string;
    readonly sessionId: string;
    readonly bytes: Uint8Array;
    readonly sha256: string;
    readonly signal: AbortSignal;
  }): Promise<void> {
    const deviceToken = await this.#store.get('deviceToken');
    if (!deviceToken) throw new Error('Connector is not paired');
    const url = `${this.#serverUrl.replace(/\/$/, '')}/v1/connector/attachments/${encodeURIComponent(input.attachmentId)}`;
    const response = await fetch(url, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${deviceToken}`,
        'Content-Type': 'application/octet-stream',
        'X-DSH-Attachment-Session': input.sessionId,
        'X-DSH-Attachment-Bytes': String(input.bytes.byteLength),
        'X-DSH-Attachment-Sha256': input.sha256,
      },
      // Node's fetch accepts any BufferSource; the DOM typing here does not.
      body: input.bytes as unknown as BodyInit,
      signal: input.signal,
    });
    if (!response.ok) {
      const error = new Error(`attachment upload failed with status ${response.status}`) as Error & { status: number };
      error.status = response.status;
      throw error;
    }
  }

  /**
   * Downloads one Server-staged phone upload. The Server already checked that
   * the id belongs to the sending phone, Session and workspace, and the device
   * token scopes the request to this desktop.
   */
  async #downloadAttachment(attachmentId: string, signal: AbortSignal): Promise<Uint8Array> {
    const deviceToken = await this.#store.get('deviceToken');
    if (!deviceToken) throw new Error('Connector is not paired');
    const url = `${this.#serverUrl.replace(/\/$/, '')}/v1/connector/uploads/${encodeURIComponent(attachmentId)}`;
    const response = await fetch(url, {
      method: 'GET',
      headers: { Authorization: `Bearer ${deviceToken}` },
      signal,
    });
    if (!response.ok) {
      throw new Error(`attachment download failed with status ${response.status}`);
    }
    return new Uint8Array(await response.arrayBuffer());
  }

  #configureHost({ deviceId, workspaces, scopes }: WorkspaceGrants & { readonly deviceId: string }): void {
    this.#interactions?.dispose();
    this.#host?.dispose();
    this.#speech?.dispose(protocolError('connector_reconfigured', 'Connector Host configuration changed'));
    this.#commands?.dispose(protocolError('connector_reconfigured', 'Connector Host configuration changed'));
    this.#policy.replace({ workspaces, scopes });
    const attachments = this.#attachmentWiring();
    this.#host = new HostSessionAdapter({
      controller: this.#ctx.sessionController,
      modelController: this.#ctx.modelController,
      llm: this.#ctx.llm,
      workspaceRegistry: this.#ctx.workspaceRegistry,
      policy: this.#policy,
      deviceId,
      emit: (event) => this.#transport.send(event),
      logger: this.#logger,
      messageFeedback: this.#ctx.get?.('messageFeedback') as HostMessageFeedbackService | undefined,
      ...(attachments ? { attachments } : {}),
      promptAttachments: {
        uploads: this.#ctx.fileUploads,
        downloads: ({ attachmentId, signal }) => this.#downloadAttachment(attachmentId, signal),
      },
      ...(this.#expertPresentation ? { expertDisplay: this.#expertPresentation } : {}),
      ...(this.#generatedExperts ? { generatedExperts: this.#generatedExperts } : {}),
    });
    this.#interactions = new InteractionBridge({
      ctx: this.#ctx,
      workspaceRegistry: this.#ctx.workspaceRegistry,
      policy: this.#policy,
      deviceId,
      emit: (event) => this.#transport.send(event),
      logger: this.#logger,
      audience: (workspaceId) => this.interactionAudience(workspaceId),
      graceMs: interactionGraceMs(),
    });
    this.#interactions.attach();
    this.#speech = new NativeSpeechBridge({
      policy: this.#policy,
      speechController: () => this.#ctx.get?.('speechController') as HostSpeechController | undefined,
      readAloud: () => this.#ctx.get?.('readAloud') as HostReadAloud | undefined,
      authorizeSession: (sessionId, workspaceId) => this.#host!.authorizeSpeechSession(sessionId, workspaceId),
    });
    this.#commands = new CommandHandler({
      transport: this.#transport,
      host: this.#host,
      interactions: this.#interactions,
      speech: this.#speech,
      logger: { info: (message: string) => {
        this.#sessionListDiagnostics.record(message);
        this.#logger.info?.(message);
      } },
    });
  }
}

/** Reads immutable message refs through the Host attachment service. */
export function hostMessageAttachmentReader(attachments: HostAttachmentsService): MessageAttachmentByteReader {
  return async ({ declaration, maxBytes, signal }) => {
    const reference = declaration.reference;
    if (declaration.kind === 'image') {
      if (!('mediaType' in reference)) throw new Error('Image attachment reference is invalid');
      const result = await attachments.readImage(reference, signal);
      if (result.data.byteLength > maxBytes) throw protocolError('attachment_too_large', 'Attachment exceeds the size limit');
      return result.data;
    }
    if ('mediaType' in reference) throw new Error('File attachment reference is invalid');
    const chunks: Uint8Array[] = [];
    let total = 0;
    for await (const chunk of attachments.readFileStream(reference, signal)) {
      total += chunk.byteLength;
      if (total > maxBytes) throw protocolError('attachment_too_large', 'Attachment exceeds the size limit');
      chunks.push(chunk);
    }
    const bytes = new Uint8Array(total);
    let offset = 0;
    for (const chunk of chunks) {
      bytes.set(chunk, offset);
      offset += chunk.byteLength;
    }
    return bytes;
  };
}

/**
 * Reads a complete file through DSH's bounded `maxFileBytes` path. A ranged
 * read is capped by the much smaller `maxBytes` window (2 MiB by default), so
 * using the Connector's 20 MiB attachment limit as a window rejects even small
 * images before any bytes are returned.
 */
export function hostAttachmentByteReader(workspaceFiles: WorkspaceFilesService): AttachmentByteReader {
  return async ({ sessionId, path, signal }) => {
    try {
      const scope = await workspaceFiles.scopeOf(sessionId, signal);
      if (!scope) throw protocolError('attachment_unavailable', 'The Host could not resolve this Session file scope');
      const result = await workspaceFiles.readBytes(scope, { path }, {}, signal);
      if (!result.eof) {
        throw protocolError('attachment_failed', 'Host returned an incomplete attachment', true);
      }
      return result.data;
    } catch (error) {
      if (isRecord(error) && error.code === 'workspace-file/too-large') {
        throw protocolError('attachment_too_large', 'The Host complete-file limit rejected this attachment');
      }
      throw error;
    }
  };
}

function attachmentMaxBytes(): number {
  const raw = process.env.DSH_CONNECT_MAX_ATTACHMENT_BYTES;
  if (!raw) return 20 << 20;
  const parsed = Number(raw);
  return Number.isFinite(parsed) && parsed > 0 ? Math.floor(parsed) : 20 << 20;
}

function interactionGraceMs(): number | undefined {
  const raw = process.env.DSH_CONNECT_INTERACTION_GRACE_MS;
  if (!raw) return undefined;
  const parsed = Number(raw);
  return Number.isSafeInteger(parsed) && parsed >= 1_000 && parsed <= 86_400_000 ? parsed : undefined;
}

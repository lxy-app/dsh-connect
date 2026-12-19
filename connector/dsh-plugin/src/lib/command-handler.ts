import { createHash } from 'node:crypto';
import type { CommandMessage, Logger, MessageTransport, TransportEnvelope, UnknownRecord } from '../types.js';
import { errorCode, errorMessage, errorRetryable, isRecord } from '../types.js';
import type {
  SessionQueueListParams,
  SessionQueueUpdateParams,
  SessionCancelParams,
  SessionCreateParams,
  SessionFeedbackDeleteParams,
  SessionFeedbackListParams,
  SessionFeedbackPutParams,
  SessionFollowParams,
  SessionListParams,
  SessionModelCatalogParams,
  SessionModelSelectParams,
  SessionPageParams,
  SessionPresetGetParams,
  SessionPromptParams,
  SessionAttachmentFetchParams,
  GeneratedExpertListParams,
  SessionGeneratedExpertPromptParams,
  SessionTranscriptParams,
  SessionUnfollowParams,
} from './host-session-adapter.js';
import type { InteractionBridge, InteractionRespondParams } from './interaction-bridge.js';
import { protocolError, RequestCache } from './request-cache.js';
import type { NativeSpeechBridge } from './native-speech.js';
import { NATIVE_SPEECH_METHODS } from './native-speech.js';

const METHODS = new Set([
  'session.list',
  'session.create',
  'session.page',
  'session.transcript',
  'session.prompt',
  'session.model.catalog',
  'session.model.select',
  'session.preset.get',
  'session.follow',
  'session.unfollow',
  'session.queue.list',
  'session.queue.update',
  'session.feedback.list',
  'session.feedback.put',
  'session.feedback.delete',
  'session.cancel',
  'session.attachment.fetch',
  'expert.generated.list', 'session.generated-expert.prompt',
  'expert.local.list', 'session.expert.get', 'session.expert.prompt',
  'interaction.respond',
  ...NATIVE_SPEECH_METHODS,
]);

type SessionMethod = 'list' | 'create' | 'page' | 'transcript' | 'prompt' | 'generated-expert.prompt' | 'model.catalog' | 'model.select' | 'preset.get' | 'follow' | 'unfollow' | 'queue.list' | 'queue.update' | 'feedback.list' | 'feedback.put' | 'feedback.delete' | 'cancel' | 'attachment.fetch';
type CommandMethod = SessionMethod | 'interaction.respond';

export interface CommandContext {
  readonly signal: AbortSignal;
  readonly requestId: string;
}

type HostMethod = (params: UnknownRecord, context: CommandContext) => unknown | Promise<unknown>;

// Method syntax intentionally describes the structural boundary accepted from
// HostSessionAdapter and small test doubles; runtime input remains validated.
export interface CommandHost {
  list?(params: SessionListParams, context: CommandContext): ReturnType<HostMethod>;
  create?(params: SessionCreateParams, context: CommandContext): ReturnType<HostMethod>;
  page?(params: SessionPageParams, context: CommandContext): ReturnType<HostMethod>;
  transcript?(params: SessionTranscriptParams, context: CommandContext): ReturnType<HostMethod>;
  prompt?(params: SessionPromptParams, context: CommandContext): ReturnType<HostMethod>;
  'model.catalog'?(params: SessionModelCatalogParams, context: CommandContext): ReturnType<HostMethod>;
  'model.select'?(params: SessionModelSelectParams, context: CommandContext): ReturnType<HostMethod>;
  'preset.get'?(params: SessionPresetGetParams, context: CommandContext): ReturnType<HostMethod>;
  follow?(params: SessionFollowParams, context: CommandContext): ReturnType<HostMethod>;
  unfollow?(params: SessionUnfollowParams, context: CommandContext): ReturnType<HostMethod>;
  'queue.list'?(params: SessionQueueListParams, context: CommandContext): ReturnType<HostMethod>;
  'queue.update'?(params: SessionQueueUpdateParams, context: CommandContext): ReturnType<HostMethod>;
  'feedback.list'?(params: SessionFeedbackListParams, context: CommandContext): ReturnType<HostMethod>;
  'feedback.put'?(params: SessionFeedbackPutParams, context: CommandContext): ReturnType<HostMethod>;
  'feedback.delete'?(params: SessionFeedbackDeleteParams, context: CommandContext): ReturnType<HostMethod>;
  cancel?(params: SessionCancelParams, context: CommandContext): ReturnType<HostMethod>;
  'attachment.fetch'?(params: SessionAttachmentFetchParams, context: CommandContext): ReturnType<HostMethod>;
  'generated-expert.prompt'?(params: SessionGeneratedExpertPromptParams, context: CommandContext): ReturnType<HostMethod>;
  'expert.generated.list'?(params: GeneratedExpertListParams, context: CommandContext): ReturnType<HostMethod>;
  respondInteraction?(params: InteractionRespondParams): ReturnType<HostMethod>;
}

type ExpertMethod = 'expert.local.list' | 'session.expert.get' | 'session.expert.prompt';

export interface ExpertCommandHost {
  'expert.local.list'?(params: UnknownRecord, context: CommandContext): unknown;
  'session.expert.get'?(params: UnknownRecord, context: CommandContext): unknown;
  'session.expert.prompt'?(params: UnknownRecord, context: CommandContext): unknown;
}

export interface CommandHandlerOptions {
  readonly transport: MessageTransport;
  readonly host: CommandHost;
  readonly experts?: ExpertCommandHost;
  readonly interactions?: Pick<InteractionBridge, 'respond'>;
  readonly speech?: Pick<NativeSpeechBridge, 'execute'>;
  readonly cache?: RequestCache;
  readonly maxTimeoutMs?: number;
  /** Optional, best-effort diagnostics; never receives command data or Host errors. */
  readonly logger?: Pick<Logger, 'info'>;
}

/** Validates, de-duplicates and executes commands on an injected Host adapter. */
export class CommandHandler {
  readonly #transport: MessageTransport;
  readonly #host: CommandHost;
  readonly #experts: ExpertCommandHost | undefined;
  readonly #cache: RequestCache;
  readonly #interactions: Pick<InteractionBridge, 'respond'> | undefined;
  readonly #speech: Pick<NativeSpeechBridge, 'execute'> | undefined;
  readonly #maxTimeoutMs: number;
  readonly #logger: Pick<Logger, 'info'> | undefined;
  #diagnosticSequence = 0;
  readonly #controllers = new Map<string, AbortController>();

  constructor({ transport, host, experts, interactions, speech, cache = new RequestCache(), maxTimeoutMs = 120_000, logger }: CommandHandlerOptions) {
    this.#transport = transport;
    this.#host = host;
    this.#experts = experts;
    this.#interactions = interactions;
    this.#speech = speech;
    this.#cache = cache;
    this.#maxTimeoutMs = maxTimeoutMs;
    this.#logger = logger;
  }

  async handle(input: unknown): Promise<void> {
    if (!isCommand(input)) return;
    const command = input;
    // A local ordinal correlates stages without exposing untrusted request IDs.
    const listTrace = command.method === 'session.list' && this.#logger?.info
      ? `trace=${++this.#diagnosticSequence} requestHash=${createHash('sha256').update(command.requestId).digest('hex').slice(0, 16)}`
      : undefined;
    if (listTrace !== undefined) this.#diagnose(listTrace, 'command_received');
    let response: TransportEnvelope;
    try {
      if (!METHODS.has(command.method)) {
        throw protocolError('method_not_found', `Unsupported method: ${command.method}`);
      }
      const result = await this.#cache.execute(
        command.requestId,
        command.method,
        () => this.#execute(command, listTrace),
        createHash('sha256').update(stableSerialize(command.params ?? {})).digest('hex'),
      );
      response = { v: 1, type: 'result', requestId: command.requestId, result };
      if (listTrace !== undefined) this.#diagnose(listTrace, 'response_constructed outcome=success');
    } catch (error) {
      if (listTrace !== undefined) this.#diagnose(listTrace, `response_constructed outcome=error category=${listErrorCategory(error)}`);
      response = {
        v: 1,
        type: 'error',
        requestId: command.requestId,
        error: {
          code: errorCode(error),
          message: errorMessage(error),
          retryable: errorRetryable(error),
        },
      };
    }
    try {
      if (listTrace !== undefined && response.type === 'result') {
        this.#diagnose(listTrace, `response_bytes value=${Buffer.byteLength(JSON.stringify(response))}`);
      }
      this.#transport.send(response);
      if (listTrace !== undefined) this.#diagnose(listTrace, 'send_queued');
    } catch (error) {
      const sendCode = errorCode(error);
      if (listTrace !== undefined) this.#diagnose(listTrace, `send_failed category=${listSendErrorCategory(error)}`);
      // A read-only list may exceed the frame limit as more Sessions are
      // authorized. Tell Server immediately rather than letting it wait for a
      // result that the transport refused to send.
      if ((command.method === 'session.list' || command.method.startsWith('speech.')) && sendCode === 'payload_too_large') {
        this.#transport.send({
          v: 1, type: 'error', requestId: command.requestId,
          error: { code: 'payload_too_large', message: command.method === 'session.list' ? 'Session list exceeds the Connector frame limit' : 'Speech response exceeds the Connector frame limit', retryable: false },
        });
        return;
      }
      // A lost response must not replace an already-completed Host outcome.
      if (sendCode !== 'connector_offline') throw error;
    }
  }

  dispose(error: unknown = protocolError('connector_stopped', 'Connector stopped')): void {
    for (const controller of this.#controllers.values()) controller.abort(error);
    this.#controllers.clear();
  }

  async #execute(command: CommandMessage, listTrace?: string): Promise<unknown> {
    const listState = listTrace === undefined ? undefined : { pending: false, startedAt: 0 };
    const method: CommandMethod = command.method === 'interaction.respond'
      ? 'interaction.respond'
      : command.method.slice('session.'.length) as SessionMethod;
    const controller = new AbortController();
    this.#controllers.set(command.requestId, controller);
    const requested = Number(command.timeoutMs ?? this.#maxTimeoutMs);
    if (!Number.isSafeInteger(requested) || requested < 1 || requested > this.#maxTimeoutMs) {
      this.#controllers.delete(command.requestId);
      throw protocolError('invalid_request', `timeoutMs must be between 1 and ${this.#maxTimeoutMs}`);
    }
    const timeoutMs = requested;
    const timer = setTimeout(() => {
      if (listState?.pending && listTrace !== undefined) {
        this.#diagnose(listTrace, `host_timeout pending=true elapsedMs=${elapsedMs(listState.startedAt)}`);
      }
      controller.abort(protocolError(
        'command_timeout',
        `${command.method} did not complete within ${timeoutMs}ms`,
      ));
    }, timeoutMs);
    timer.unref();
    try {
      const params: unknown = command.params ?? {};
      const context: CommandContext = { signal: controller.signal, requestId: command.requestId };
      if (command.method.startsWith('speech.')) {
        if (!this.#speech) throw protocolError('method_not_found', `Host adapter does not implement ${command.method}`);
        return await this.#speech.execute(command.method, params as UnknownRecord, context);
      }
      if (command.method === 'expert.generated.list') {
        const handler = this.#host['expert.generated.list'];
        if (!handler) throw protocolError('method_not_found', `Host adapter does not implement ${command.method}`);
        return await handler.call(this.#host, params as GeneratedExpertListParams, context);
      }
      if (isExpertMethod(command.method)) {
        const handler = this.#experts?.[command.method];
        if (!handler) throw protocolError('method_not_found', `Host adapter does not implement ${command.method}`);
        return await handler.call(this.#experts, params as UnknownRecord, context);
      }
      switch (method) {
        case 'list':
          return await this.#executeList(params as SessionListParams, context, command.method, listTrace, listState);
        case 'create':
          return await this.#requireMethod('create', command.method).call(this.#host, params as SessionCreateParams, context);
        case 'page':
          return await this.#requireMethod('page', command.method).call(this.#host, params as SessionPageParams, context);
        case 'transcript':
          return await this.#requireMethod('transcript', command.method).call(this.#host, params as SessionTranscriptParams, context);
        case 'prompt':
          return await this.#requireMethod('prompt', command.method).call(this.#host, params as SessionPromptParams, context);
        case 'generated-expert.prompt':
          return await this.#requireMethod('generated-expert.prompt', command.method)
            .call(this.#host, params as SessionGeneratedExpertPromptParams, context);
        case 'model.catalog':
          return await this.#requireMethod('model.catalog', command.method)
            .call(this.#host, params as SessionModelCatalogParams, context);
        case 'model.select':
          return await this.#requireMethod('model.select', command.method)
            .call(this.#host, params as SessionModelSelectParams, context);
        case 'preset.get':
          return await this.#requireMethod('preset.get', command.method)
            .call(this.#host, params as SessionPresetGetParams, context);
        case 'follow':
          return await this.#requireMethod('follow', command.method).call(this.#host, params as SessionFollowParams, context);
        case 'unfollow':
          return await this.#requireMethod('unfollow', command.method).call(this.#host, params as SessionUnfollowParams, context);
        case 'queue.list':
          return await this.#requireMethod('queue.list', command.method).call(this.#host, params as SessionQueueListParams, context);
        case 'queue.update':
          return await this.#requireMethod('queue.update', command.method).call(this.#host, params as SessionQueueUpdateParams, context);
        case 'feedback.list':
          return await this.#requireMethod('feedback.list', command.method)
            .call(this.#host, params as SessionFeedbackListParams, context);
        case 'feedback.put':
          return await this.#requireMethod('feedback.put', command.method)
            .call(this.#host, params as SessionFeedbackPutParams, context);
        case 'feedback.delete':
          return await this.#requireMethod('feedback.delete', command.method)
            .call(this.#host, params as SessionFeedbackDeleteParams, context);
        case 'cancel':
          return await this.#requireMethod('cancel', command.method).call(this.#host, params as SessionCancelParams, context);
        case 'attachment.fetch':
          return await this.#requireMethod('attachment.fetch', command.method)
            .call(this.#host, params as SessionAttachmentFetchParams, context);
        case 'interaction.respond': {
          if (!this.#interactions) {
            throw protocolError('method_not_found', `Host adapter does not implement ${command.method}`);
          }
          return this.#interactions.respond(params as InteractionRespondParams);
        }
      }
    } catch (error) {
      if (controller.signal.aborted) throw controller.signal.reason;
      throw error;
    } finally {
      clearTimeout(timer);
      this.#controllers.delete(command.requestId);
    }
  }

  async #executeList(
    params: SessionListParams, context: CommandContext, method: string,
    trace?: string, state?: { pending: boolean; startedAt: number },
  ): Promise<unknown> {
    // Timing spans only the Host invocation, not cache lookup or response transport.
    const startedAt = trace === undefined ? 0 : performance.now();
    if (state) {
      state.startedAt = startedAt;
      state.pending = true;
    }
    if (trace !== undefined) this.#diagnose(trace, 'host_started');
    try {
      const result = await this.#requireMethod('list', method).call(this.#host, params, context);
      if (trace !== undefined) this.#diagnose(trace, `host_finished outcome=success elapsedMs=${elapsedMs(startedAt)}`);
      return result;
    } catch (error) {
      const cause = context.signal.aborted ? context.signal.reason : error;
      if (trace !== undefined) {
        this.#diagnose(trace, `host_finished outcome=error category=${listErrorCategory(cause)} elapsedMs=${elapsedMs(startedAt)}`);
      }
      throw error;
    } finally {
      if (state) state.pending = false;
    }
  }

  #diagnose(trace: string, stage: string): void {
    try {
      this.#logger?.info?.(`DSH Connect session.list ${trace} ${stage}`);
    } catch {
      // Logging must never change the Host result or the wire response.
    }
  }

  #requireMethod<K extends SessionMethod>(method: K, commandMethod: string): NonNullable<CommandHost[K]> {
    const handler = this.#host[method];
    if (!handler) {
      throw protocolError('method_not_found', `Host adapter does not implement ${commandMethod}`);
    }
    return handler as NonNullable<CommandHost[K]>;
  }
}

function elapsedMs(startedAt: number): number {
  return Math.max(0, Math.round(performance.now() - startedAt));
}

/** Never print an arbitrary Host code/message: both may contain private data. */
function listErrorCategory(error: unknown): 'timeout' | 'cancelled' | 'request' | 'host' {
  switch (errorCode(error)) {
    case 'command_timeout': return 'timeout';
    case 'connector_stopped': return 'cancelled';
    case 'invalid_request':
    case 'idempotency_conflict':
    case 'method_not_found': return 'request';
    default: return 'host';
  }
}

function listSendErrorCategory(error: unknown): 'payload_too_large' | 'connector_backpressure' | 'connector_offline' | 'other' {
  switch (errorCode(error)) {
    case 'payload_too_large': return 'payload_too_large';
    case 'connector_backpressure': return 'connector_backpressure';
    case 'connector_offline': return 'connector_offline';
    default: return 'other';
  }
}

function isExpertMethod(value: string): value is ExpertMethod {
  return value === 'expert.local.list' || value === 'session.expert.get' || value === 'session.expert.prompt';
}

function isCommand(value: unknown): value is CommandMessage {
  return isRecord(value)
    && value.v === 1
    && value.type === 'command'
    && typeof value.requestId === 'string'
    && value.requestId.length > 0
    && typeof value.method === 'string';
}

function stableSerialize(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableSerialize).join(',')}]`;
  if (isRecord(value)) {
    return `{${Object.keys(value).sort().map((key) =>
      `${JSON.stringify(key)}:${stableSerialize(value[key])}`).join(',')}}`;
  }
  return JSON.stringify(value) ?? 'undefined';
}

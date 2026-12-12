import { createHash, randomUUID } from 'node:crypto';
import { parseCreatedExpert } from './expert-creation-files.js';
import { ProtocolError, protocolError } from './request-cache.js';

const MAX_DESCRIPTION = 4096;
const MAX_OUTPUT = 128 * 1024;
const JOB_TTL_MS = 30 * 60_000;
const GENERATION_ERROR_CODES = new Set([
  'invalid_request', 'invalid_draft', 'invalid_response', 'model_unavailable', 'payload_too_large',
  'timeout', 'cancelled', 'outcome_unknown', 'method_not_supported',
]);

interface ModelChoice { readonly provider: string; readonly model: string; readonly reasoningEffort?: string }
interface GenerationEvent { readonly type: string; readonly data: unknown }
interface GenerationAgent {
  followup(message: { readonly id: string; readonly role: 'user'; readonly content: readonly { readonly type: 'text'; readonly text: string }[];
    readonly source: { readonly kind: 'user' } }): void;
  whenIdle(): Promise<void>;
  cancel(cause: { readonly kind: 'user' }): void;
  readonly session: { snapshotEvents(): readonly GenerationEvent[] };
}
interface AgentHandle { readonly agent: GenerationAgent; dispose(): Promise<void> }
export interface GenerationServices {
  readonly defaultModel: { currentSelection(): ModelChoice };
  readonly agents: { create(options: { readonly sessionId: string; readonly signal?: AbortSignal;
    readonly agentOptions: ModelChoice & { readonly maxTokens: number };
    readonly setup: (ctx: { readonly tools: { guard(block: () => string): () => void } }) => void }): Promise<AgentHandle> };
  readonly sessionExists?: (sessionId: string) => Promise<boolean>;
}
export interface GenerationStatus {
  readonly status: 'running' | 'done' | 'failed';
  readonly pluginJson?: string;
  readonly agentMd?: string;
  readonly errorCode?: string;
  /** Safe diagnostic produced by this module; provider errors are never forwarded verbatim. */
  readonly errorMessage?: string;
}
interface Job { readonly requestHash: string; readonly owner: string; readonly createdAt: number; status: GenerationStatus }

export function parseGeneration(text: string): { pluginJson: string; agentMd: string } {
  if (Buffer.byteLength(text, 'utf8') > MAX_OUTPUT) throw protocolError('payload_too_large', 'Expert generation exceeds output limit');
  const json = /```json\s*\n([\s\S]*?)\n```/i.exec(text);
  const md = /```(?:md|markdown)\s*\n([\s\S]*?)\n```/i.exec(text);
  if (!json?.[1] || !md?.[1]) throw protocolError('invalid_response', 'Expert generation is incomplete');
  const pluginJson = json[1].trim(); const agentMd = md[1].trim();
  try {
    parseCreatedExpert(pluginJson, agentMd);
  } catch (error) {
    if (error instanceof ProtocolError && error.code === 'invalid_request') {
      throw protocolError('invalid_draft', error.message);
    }
    throw error;
  }
  return { pluginJson, agentMd };
}

/** An in-memory Owner-only job coordinator: generation never installs or publishes. */
export class ExpertGenerationJobs {
  readonly #jobs = new Map<string, Job>();
  readonly #active = new Map<string, AgentHandle>();
  readonly #controllers = new Map<string, AbortController>();
  #disposed = false;
  constructor(private readonly services: GenerationServices, private readonly timeoutMs = 90_000) {}

  dispose(): void {
    this.#disposed = true;
    for (const controller of this.#controllers.values()) controller.abort();
    for (const [id, handle] of this.#active) {
      handle.agent.cancel({ kind: 'user' });
      const job = this.#jobs.get(id);
      if (job) job.status = { status: 'failed', errorCode: 'cancelled' };
    }
  }

  start(owner: string, requestId: string, description: string, selection?: ModelChoice): { jobId: string } {
    if (this.#disposed) throw protocolError('method_not_supported', 'Expert generation is unavailable');
    if (!/^[-_a-zA-Z0-9]{8,128}$/.test(requestId) || typeof description !== 'string'
      || !description.trim() || Buffer.byteLength(description, 'utf8') > MAX_DESCRIPTION) {
      throw protocolError('invalid_request', 'Valid requestId and description required');
    }
    const model = selection ?? this.services.defaultModel.currentSelection();
    if (!model?.provider || !model.model) throw protocolError('model_unavailable', 'No configured model for expert generation');
    // Do not retain the user description in the status map or logs.
    const fingerprint = createHash('sha256').update(JSON.stringify([description, model.provider, model.model, model.reasoningEffort])).digest('hex');
    const jobId = `expert-generation-${requestId}`;
    const prior = this.#jobs.get(jobId);
    if (prior) {
      if (prior.owner !== owner || prior.requestHash !== fingerprint) throw protocolError('idempotency_conflict', 'Generation request changed');
      return { jobId };
    }
    for (const [id, job] of this.#jobs) if (Date.now() - job.createdAt > JOB_TTL_MS) this.#jobs.delete(id);
    if (this.#jobs.size >= 32) throw protocolError('request_in_flight', 'Too many generation requests');
    this.#jobs.set(jobId, { owner, requestHash: fingerprint, createdAt: Date.now(), status: { status: 'running' } });
    void this.#run(jobId, description, model);
    return { jobId };
  }

  status(owner: string, jobId: string): GenerationStatus {
    const job = this.#jobs.get(jobId);
    if (!job || job.owner !== owner) throw protocolError('not_found', 'Generation job not found');
    return job.status;
  }

  async #run(jobId: string, description: string, selection: ModelChoice): Promise<void> {
    const job = this.#jobs.get(jobId)!;
    let handle: AgentHandle | undefined;
    const controller = new AbortController();
    this.#controllers.set(jobId, controller);
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    const aborted = new Promise<never>((_, reject) => {
      controller.signal.addEventListener('abort', () => {
        handle?.agent.cancel({ kind: 'user' });
        reject(protocolError(this.#disposed ? 'cancelled' : 'timeout', 'Expert generation stopped before completion'));
      }, { once: true });
    });
    try {
      const sessionId = `dsc-gen-${createHash('sha256').update(jobId).digest('hex').slice(0, 32)}`;
      if (await Promise.race([this.services.sessionExists?.(sessionId) ?? Promise.resolve(false), aborted])) {
        throw protocolError('outcome_unknown', 'This generation request already has a Session');
      }
      const creating = this.services.agents.create({ sessionId, signal: controller.signal,
        agentOptions: { ...selection, maxTokens: 4096 },
        setup: (ctx) => { ctx.tools.guard(() => 'Expert generation cannot execute tools'); },
      }).then(async (created) => {
        if (controller.signal.aborted) { await created.dispose(); throw protocolError('cancelled', 'Expert generation stopped'); }
        return created;
      });
      handle = await Promise.race([creating, aborted]);
      if (this.#disposed) throw protocolError('cancelled', 'Expert generation was stopped');
      this.#active.set(jobId, handle);
      const messageId = `dsc-gen-message-${randomUUID()}`;
      handle.agent.followup({ id: messageId, role: 'user', source: { kind: 'user' }, content: [{ type: 'text',
        text: `Create ONE expert definition from this description. Return exactly two fenced blocks: json with keys name,expertType="agent",displayName,description,profession; markdown with the agent role instructions. No tools, no secrets, no external references.\n\n${description}` }] });
      await Promise.race([handle.agent.whenIdle(), aborted]);
      controller.signal.throwIfAborted();
      const events = handle.agent.session.snapshotEvents();
      if (events.some((event) => event.type === 'tool/call' || event.type === 'tool/result')) {
        throw protocolError('invalid_response', 'Expert generation attempted a tool');
      }
      const completion = events.findLast((event) => event.type === 'turn/end');
      if (!completion || !isRecord(completion.data) || !isRecord(completion.data.reason)
        || completion.data.reason.kind !== 'completed') throw protocolError('invalid_response', 'Expert generation did not complete');
      const output = events.findLast((event) => event.type === 'assistant/message');
      if (!output || !isRecord(output.data) || !isRecord(output.data.message)
        || !Array.isArray(output.data.message.content)) throw protocolError('invalid_response', 'Expert generation produced no answer');
      const text = output.data.message.content.filter((part: unknown) => isRecord(part) && part.type === 'text'
        && typeof part.text === 'string').map((part: { text: string }) => part.text).join('');
      const candidate = parseGeneration(text);
      if (this.#disposed) throw protocolError('cancelled', 'Expert generation was stopped');
      job.status = { status: 'done', ...candidate };
    } catch (error) {
      const candidate = isRecord(error) && typeof error.code === 'string' ? error.code : '';
      const errorCode = GENERATION_ERROR_CODES.has(candidate) ? candidate : 'generation_failed';
      job.status = { status: 'failed', errorCode,
        ...(error instanceof ProtocolError && error.code === errorCode ? { errorMessage: error.message } : {}) };
    } finally {
      clearTimeout(timer); this.#controllers.delete(jobId); this.#active.delete(jobId);
      await handle?.dispose().catch(() => undefined);
    }
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

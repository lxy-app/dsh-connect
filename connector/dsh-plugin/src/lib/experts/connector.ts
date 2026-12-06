import type { WorkspaceRegistry } from '../../host-api.js';
import type { HostSessionAdapter } from '../host-session-adapter.js';
import type { ExpertLocalSummary, SessionExpertGetResult, SessionExpertPromptResult, UnknownRecord } from '../../types.js';
import { isRecord } from '../../types.js';
import type { CommandContext } from '../command-handler.js';
import { protocolError } from '../request-cache.js';
import type { WorkspacePolicy } from '../workspace-policy.js';
import type { ExpertRuntime } from './runtime.js';
import { readExpertRef } from './schema.js';

export class ExpertConnectorCommands {
  constructor(
    private readonly runtime: ExpertRuntime,
    private readonly policy: WorkspacePolicy,
    private readonly workspaces: WorkspaceRegistry,
    _sessionLocks?: Pick<HostSessionAdapter, 'runExpertPromptSerialized'>,
  ) {}

  async 'expert.local.list'(params: UnknownRecord): Promise<{ experts: ExpertLocalSummary[] }> {
    onlyKeys(params, ['workspaceId']);
    const workspaceId = text(params.workspaceId, 'workspaceId', 128);
    this.policy.authorize(workspaceId, 'read');
    throw protocolError('method_not_supported', 'legacy_expert_retired: remote expert catalog is unavailable');
  }

  async 'session.expert.get'(params: UnknownRecord, context: CommandContext): Promise<SessionExpertGetResult> {
    onlyKeys(params, ['sessionId', 'workspaceId']);
    const sessionId = text(params.sessionId, 'sessionId', 128);
    const workspaceId = text(params.workspaceId, 'workspaceId', 128);
    this.policy.authorize(workspaceId, 'read');
    return this.runtime.getSession(sessionId, workspaceId, context.signal);
  }

  async 'session.expert.prompt'(params: UnknownRecord, context: CommandContext): Promise<SessionExpertPromptResult> {
    onlyKeys(params, ['sessionId', 'workspaceId', 'mode', 'content', 'clientTimeZone', 'expertSelection', 'clearExpert']);
    const sessionId = text(params.sessionId, 'sessionId', 128);
    const workspaceId = text(params.workspaceId, 'workspaceId', 128);
    this.policy.authorize(workspaceId, 'prompt');
    if (params.mode !== 'queue') throw protocolError('invalid_request', 'Expert prompt mode must be queue');
    if (!Array.isArray(params.content) || params.content.length !== 1) {
      throw protocolError('unsupported_content', 'M1 expert prompts require exactly one text part');
    }
    const part: unknown = params.content[0];
    if (!isRecord(part) || part.type !== 'text') throw protocolError('unsupported_content', 'M1 expert prompts are text-only');
    onlyKeys(part, ['type', 'text']);
    const promptText = text(part.text, 'text', 64 * 1024);
    if (Buffer.byteLength(promptText, 'utf8') > 64 * 1024) throw protocolError('payload_too_large', 'Expert text exceeds 64 KiB');
    const expertSelection = params.expertSelection === null ? null : readExpertRef(params.expertSelection);
    if ((expertSelection === null) !== (params.clearExpert === true)) {
      throw protocolError('invalid_request', 'Only null + clearExpert:true selects the standard assistant');
    }
    if (params.clientTimeZone !== undefined) text(params.clientTimeZone, 'clientTimeZone', 128);
    context.signal.throwIfAborted();
    this.policy.authorize(workspaceId, 'prompt');
    if (!this.workspaces.list().some((space) => space.id === workspaceId && space.sessionIds.includes(sessionId))) {
      throw protocolError('workspace_mismatch', 'Session belongs to another workspace');
    }
    throw protocolError('method_not_supported', 'legacy_expert_retired: use the new local Expert management');
  }
}

export function onlyKeys(value: unknown, allowed: readonly string[]): asserts value is UnknownRecord {
  if (!isRecord(value) || Array.isArray(value)) throw protocolError('invalid_request', 'Parameters must be an object');
  const keys = new Set(allowed);
  const extra = Object.keys(value).find((key) => !keys.has(key));
  if (extra) throw protocolError('invalid_request', `Unsupported parameter: ${extra}`);
}

export function text(value: unknown, field: string, maximum: number): string {
  if (typeof value !== 'string' || !value.trim() || value.length > maximum) {
    throw protocolError('invalid_request', `${field} must contain 1-${maximum} characters`);
  }
  return value;
}

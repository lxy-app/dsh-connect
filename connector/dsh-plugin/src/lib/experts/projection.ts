import { createHash } from 'node:crypto';
import type { ExpertRefV1 } from '../../types.js';
import { isRecord } from '../../types.js';
import { protocolError } from '../request-cache.js';
import { readExpertRef, sameRef } from './schema.js';

export const EXPERT_COMMAND = 'expert';
export const EXPERT_PROJECTION = 'dshConnectExpert';

export interface ExpertIntent {
  readonly v: 1;
  readonly requestId: string;
  readonly workspaceId?: string;
  readonly messageId: string;
  readonly expert: ExpertRefV1 | null;
  readonly clearExpert?: true;
  readonly prompt: string;
  readonly clientTimeZone?: string;
}

export type ExpertStage = 'selected' | 'pending' | 'claimed' | 'admitted' | 'request-built' | 'error' | 'unknown' | 'canceled';

export interface ExpertSelectionWire {
  readonly requestId: string;
  readonly messageId: string;
  readonly expert: ExpertRefV1 | null;
  readonly selectionSeq: number;
}

export interface ExpertBuiltWire extends ExpertSelectionWire {
  readonly requestBuiltSeq: number;
  readonly effectiveFromTurn: number;
}

export interface ExpertWireView {
  readonly selected: ExpertSelectionWire | null;
  readonly built: ExpertBuiltWire | null;
  readonly currentTurn: number | null;
  /** Any retired Expert request, even an unresolved one with no selected/built ref. */
  readonly hasLegacyHistory: boolean;
}

export interface ExpertRequestFact {
  readonly intentHash: string;
  readonly promptHash: string;
  readonly expert: ExpertRefV1 | null;
  readonly targetMessageId: string;
  readonly stage: ExpertStage;
  readonly observedMessageId: string | null;
  readonly intentSeq: number;
  readonly selectedSeq: number | null;
  readonly claimedSeq: number | null;
  readonly admittedSeq: number | null;
  readonly builtSeq: number | null;
  readonly builtTurn: number | null;
  readonly conflict: boolean;
  readonly error?: string;
}

export interface ExpertProjectionFact {
  readonly inheritedEventCount: number;
  readonly runs: Readonly<Record<string, { requestId: string; intentHash: string }>>;
  readonly requests: Readonly<Record<string, ExpertRequestFact>>;
  readonly inbox: { readonly 'next-turn': readonly string[]; readonly 'next-step': readonly string[] };
  readonly pendingByMessage: Readonly<Record<string, string>>;
  readonly claimQueue: readonly string[];
  readonly activeStep: {
    readonly turn: number;
    readonly step: number;
    readonly targets: readonly string[];
    readonly admitted: readonly string[];
  } | null;
  readonly view: ExpertWireView;
}

export interface LogEvent {
  readonly type: string;
  readonly seq: number;
  readonly data: unknown;
}

export function emptyProjection(inheritedEventCount = 0): ExpertProjectionFact {
  return {
    inheritedEventCount, runs: {}, requests: {},
    inbox: { 'next-turn': [], 'next-step': [] }, pendingByMessage: {}, claimQueue: [], activeStep: null,
    view: { selected: null, built: null, currentTurn: null, hasLegacyHistory: false },
  };
}

export function readIntent(value: unknown): ExpertIntent {
  let input = value;
  if (typeof value === 'string') {
    try { input = JSON.parse(value.trim()); }
    catch { throw protocolError('invalid_request', 'Expert command expects JSON'); }
  }
  if (!isRecord(input) || Array.isArray(input)) throw protocolError('invalid_request', 'Expert command expects an object');
  const allowed = new Set(['v', 'requestId', 'workspaceId', 'messageId', 'expert', 'clearExpert', 'prompt', 'clientTimeZone']);
  const extra = Object.keys(input).find((key) => !allowed.has(key));
  if (extra) throw protocolError('invalid_request', `Unsupported expert field: ${extra}`);
  if (input.v !== 1) throw protocolError('invalid_request', 'Expert command v must be 1');
  if (typeof input.requestId !== 'string' || !input.requestId.trim() || input.requestId.length > 128) {
    throw protocolError('invalid_request', 'requestId must contain 1-128 characters');
  }
  if (input.workspaceId !== undefined
    && (typeof input.workspaceId !== 'string' || !input.workspaceId.trim() || input.workspaceId.length > 128)) {
    throw protocolError('invalid_request', 'workspaceId must contain 1-128 characters');
  }
  if (typeof input.messageId !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(input.messageId)) {
    throw protocolError('invalid_request', 'messageId must be a stable identifier');
  }
  const expert = input.expert === null ? null : readExpertRef(input.expert);
  if ((expert === null) !== (input.clearExpert === true)) {
    throw protocolError('invalid_request', 'Use expertSelection:null with clearExpert:true to select the standard assistant');
  }
  if (typeof input.prompt !== 'string' || !input.prompt.trim() || Buffer.byteLength(input.prompt, 'utf8') > 64 * 1024) {
    throw protocolError('invalid_request', 'Expert prompt must be non-empty text of at most 64 KiB');
  }
  if (input.clientTimeZone !== undefined
    && (typeof input.clientTimeZone !== 'string' || !input.clientTimeZone.trim() || input.clientTimeZone.length > 128)) {
    throw protocolError('invalid_request', 'clientTimeZone must contain 1-128 characters');
  }
  return {
    v: 1, requestId: input.requestId, ...(input.workspaceId === undefined ? {} : { workspaceId: input.workspaceId }),
    messageId: input.messageId, expert,
    ...(expert === null ? { clearExpert: true as const } : {}), prompt: input.prompt,
    ...(input.clientTimeZone === undefined ? {} : { clientTimeZone: input.clientTimeZone }),
  };
}

export function intentDigest(intent: ExpertIntent): string {
  return sha256(JSON.stringify(intent));
}

export function promptDigest(prompt: string): string { return sha256(prompt); }

export function foldExpertEvent(old: ExpertProjectionFact, event: LogEvent): ExpertProjectionFact {
  if (event.type === 'turn/start') {
    const turn = integer(event.data, 'turn', true);
    if (turn === null || old.view.currentTurn === turn) return old;
    return { ...old, activeStep: null, view: { ...old.view, currentTurn: turn } };
  }
  if (event.type === 'step/start') {
    const turn = integer(event.data, 'turn', true);
    const step = integer(event.data, 'step', true);
    if (turn === null || step === null) return old;
    const targets = old.claimQueue.filter((requestId) => {
      const request = old.requests[requestId];
      return request && request.claimedSeq !== null && request.admittedSeq === null && request.builtSeq === null;
    });
    return { ...old, claimQueue: [], activeStep: { turn, step, targets: [...new Set(targets)], admitted: [] } };
  }
  if (event.type === 'step/end') return old.activeStep === null ? old : { ...old, activeStep: null };
  if (event.type === 'command/run' && isRecord(event.data) && event.data.name === EXPERT_COMMAND) {
    if (typeof event.data.commandId !== 'string' || typeof event.data.args !== 'string') return old;
    try {
      const intent = readIntent(event.data.args);
      const hash = intentDigest(intent);
      const previous = old.requests[intent.requestId];
      const request: ExpertRequestFact = previous ? { ...previous, conflict: previous.conflict || previous.intentHash !== hash } : {
        intentHash: hash, promptHash: promptDigest(intent.prompt), expert: intent.expert, targetMessageId: intent.messageId,
        stage: 'selected', observedMessageId: null, intentSeq: event.seq, selectedSeq: null, claimedSeq: null,
        admittedSeq: null, builtSeq: null, builtTurn: null, conflict: false,
      };
      return publish({
        ...old,
        runs: { ...old.runs, [event.data.commandId]: { requestId: intent.requestId, intentHash: hash } },
        requests: { ...old.requests, [intent.requestId]: request },
      });
    } catch { return old; }
  }
  if (event.type === 'command/done' && isRecord(event.data) && typeof event.data.commandId === 'string') {
    const run = old.runs[event.data.commandId];
    const request = run ? old.requests[run.requestId] : undefined;
    if (!run || !request) return old;
    const result = isRecord(event.data.result) ? event.data.result : event.data;
    const failed = result.kind === 'error';
    const error = failed && typeof result.text === 'string' ? result.text.slice(0, 500) : undefined;
    const stage = failed && request.observedMessageId === null && request.admittedSeq === null ? 'error'
      : !failed && request.stage === 'selected' ? 'unknown' : request.stage;
    return publish({ ...old, requests: { ...old.requests, [run.requestId]: { ...request, stage, ...(error ? { error } : {}) } } });
  }
  if (event.type === 'agent/inbox/spliced' && isRecord(event.data)) {
    const target = event.data.target === 'next-turn' ? 'next-turn' : event.data.target === 'next-step' ? 'next-step' : null;
    const start = integer(event.data, 'start', false);
    const removedCount = event.data.removedCount === undefined ? 0 : integer(event.data, 'removedCount', false);
    if (!target || start === null || removedCount === null || !Array.isArray(event.data.inserted)) return old;
    const queue = old.inbox[target];
    if (start > queue.length || start + removedCount > queue.length) return old;
    const removed = queue.slice(start, start + removedCount);
    const requests = { ...old.requests };
    const pendingByMessage = { ...old.pendingByMessage };
    const claimQueue = [...old.claimQueue];
    for (const messageId of removed) {
      const requestId = pendingByMessage[messageId];
      const request = requestId ? requests[requestId] : undefined;
      if (!requestId || !request) continue;
      const canceled = event.data.outcome === 'canceled';
      requests[requestId] = {
        ...request,
        stage: request.admittedSeq === null ? (canceled ? 'canceled' : 'claimed') : request.stage,
        claimedSeq: canceled ? request.claimedSeq : event.seq,
      };
      delete pendingByMessage[messageId];
      if (!canceled) claimQueue.push(requestId);
    }
    const insertedIds: string[] = [];
    for (const value of event.data.inserted) {
      if (!isRecord(value) || typeof value.id !== 'string') continue;
      insertedIds.push(value.id);
      const requestId = matchingRequest(old, value);
      const request = requestId ? requests[requestId] : undefined;
      if (!requestId || !request || (request.observedMessageId !== null && request.observedMessageId !== value.id)) continue;
      requests[requestId] = {
        ...request, stage: request.admittedSeq === null ? 'pending' : request.stage,
        observedMessageId: value.id, selectedSeq: event.seq,
      };
      pendingByMessage[value.id] = requestId;
    }
    return publish({
      ...old, inbox: { ...old.inbox, [target]: queue.toSpliced(start, removedCount, ...insertedIds) },
      requests, pendingByMessage, claimQueue,
    });
  }
  if (event.type === 'user/message') {
    if (!isRecord(event.data)) return old;
    const requestId = matchingRequest(old, event.data);
    const request = requestId ? old.requests[requestId] : undefined;
    if (!requestId || !request || typeof event.data.id !== 'string') {
      // Runtime context and ordinary input do not cancel this step's expert targets.
      return old;
    }
    const admitted = request.admittedSeq !== null;
    const activeStep = old.activeStep && old.activeStep.targets.includes(requestId)
      ? { ...old.activeStep, admitted: [...new Set([...old.activeStep.admitted, requestId])] }
      : old.activeStep;
    return publish({
      ...old, activeStep,
      requests: { ...old.requests, [requestId]: {
        ...request, stage: request.builtSeq === null ? 'admitted' : request.stage,
        observedMessageId: event.data.id, selectedSeq: request.selectedSeq ?? event.seq,
        admittedSeq: request.admittedSeq ?? event.seq,
      } },
      pendingByMessage: admitted ? old.pendingByMessage : omit(old.pendingByMessage, event.data.id),
    });
  }
  if (event.type === 'request/header') {
    const step = old.activeStep;
    if (!step || event.seq < old.inheritedEventCount || old.view.currentTurn !== step.turn) return old;
    const requests = { ...old.requests };
    let changed = false;
    for (const requestId of step.admitted) {
      const request = requests[requestId];
      if (!request || request.admittedSeq === null || request.admittedSeq < old.inheritedEventCount
        || request.admittedSeq >= event.seq || request.builtSeq !== null) continue;
      requests[requestId] = { ...request, stage: 'request-built', builtSeq: event.seq, builtTurn: step.turn };
      changed = true;
    }
    return changed ? publish({ ...old, requests, activeStep: null }) : old;
  }
  return old;
}

export function foldLog(events: readonly LogEvent[], inheritedEventCount = 0): ExpertProjectionFact {
  let state = emptyProjection(inheritedEventCount);
  for (const event of events) state = foldExpertEvent(state, event);
  return state;
}

export function projectionDefinition() {
  return {
    key: EXPERT_PROJECTION, stateVersion: 3,
    stateSchema: { parse: readProjectionState },
    init: (_header: unknown, inheritedEventCount: number) => emptyProjection(inheritedEventCount),
    apply: foldExpertEvent,
    wire: { summary: false, viewSchema: { parse: readWireView }, view: (state: ExpertProjectionFact) => state.view },
  } as const;
}

export function readWireView(value: unknown): ExpertWireView {
  if (!isRecord(value) || Array.isArray(value)) throw protocolError('invalid_response', 'Invalid expert projection');
  return {
    selected: value.selected === null ? null : readSelection(value.selected),
    built: value.built === null ? null : readBuilt(value.built),
    currentTurn: value.currentTurn === null ? null : requiredInteger(value.currentTurn, true),
    hasLegacyHistory: value.hasLegacyHistory === true || value.hasLegacyHistory === false
      ? value.hasLegacyHistory : true,
  };
}

function matchingRequest(state: ExpertProjectionFact, message: Record<string, unknown>): string | null {
  if (!isRecord(message.source) || message.source.kind !== 'user' || typeof message.source.rpcId !== 'string') return null;
  const request = state.requests[message.source.rpcId];
  if (!request || message.id !== request.targetMessageId || !Array.isArray(message.content) || message.content.length !== 1) return null;
  const part: unknown = message.content[0];
  if (!isRecord(part) || part.type !== 'text' || typeof part.text !== 'string' || promptDigest(part.text) !== request.promptHash) return null;
  return message.source.rpcId;
}

function publish(state: ExpertProjectionFact): ExpertProjectionFact {
  let selected: ExpertRequestFact | undefined;
  let built: ExpertRequestFact | undefined;
  for (const request of Object.values(state.requests)) {
    if (request.selectedSeq !== null && ['pending', 'claimed', 'admitted', 'request-built'].includes(request.stage)
      && (!selected || request.selectedSeq > Number(selected.selectedSeq))) selected = request;
    if (request.builtSeq !== null && request.builtSeq >= state.inheritedEventCount
      && (!built || request.builtSeq > Number(built.builtSeq))) built = request;
  }
  const selectedWire = selected && selected.selectedSeq !== null ? {
    requestId: Object.keys(state.requests).find((key) => state.requests[key] === selected)!,
    messageId: selected.targetMessageId, expert: selected.expert, selectionSeq: selected.selectedSeq,
  } : null;
  const builtWire = built && built.builtSeq !== null && built.selectedSeq !== null && built.builtTurn !== null ? {
    requestId: Object.keys(state.requests).find((key) => state.requests[key] === built)!,
    messageId: built.targetMessageId, expert: built.expert, selectionSeq: built.selectedSeq,
    requestBuiltSeq: built.builtSeq, effectiveFromTurn: built.builtTurn,
  } : null;
  const nextView = { selected: selectedWire, built: builtWire, currentTurn: state.view.currentTurn,
    hasLegacyHistory: Object.keys(state.requests).length > 0 || state.view.hasLegacyHistory };
  if (equalView(state.view, nextView)) return state;
  return { ...state, view: nextView };
}

function equalView(a: ExpertWireView, b: ExpertWireView): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

function readSelection(value: unknown): ExpertSelectionWire {
  if (!isRecord(value) || Array.isArray(value)) throw protocolError('invalid_response', 'Invalid selected expert');
  return {
    requestId: requiredString(value.requestId), messageId: requiredString(value.messageId),
    expert: value.expert === null ? null : readExpertRef(value.expert), selectionSeq: requiredInteger(value.selectionSeq, false),
  };
}

function readBuilt(value: unknown): ExpertBuiltWire {
  const selection = readSelection(value);
  if (!isRecord(value)) throw protocolError('invalid_response', 'Invalid built expert');
  return { ...selection, requestBuiltSeq: requiredInteger(value.requestBuiltSeq, false), effectiveFromTurn: requiredInteger(value.effectiveFromTurn, true) };
}

function readProjectionState(value: unknown): ExpertProjectionFact {
  if (!isRecord(value) || Array.isArray(value) || !Number.isSafeInteger(value.inheritedEventCount)
    || Number(value.inheritedEventCount) < 0 || !isRecord(value.runs) || !isRecord(value.requests)
    || !isRecord(value.inbox) || !Array.isArray(value.inbox['next-turn']) || !Array.isArray(value.inbox['next-step'])
    || !isRecord(value.pendingByMessage) || !Array.isArray(value.claimQueue)) throw protocolError('invalid_response', 'Invalid expert projection state');
  const inheritedEventCount = Number(value.inheritedEventCount);
  const runs: Record<string, { requestId: string; intentHash: string }> = {};
  for (const [id, run] of Object.entries(value.runs)) {
    if (!isRecord(run) || typeof run.requestId !== 'string' || typeof run.intentHash !== 'string') throw protocolError('invalid_response', 'Invalid expert run');
    runs[id] = { requestId: run.requestId, intentHash: run.intentHash };
  }
  const requests: Record<string, ExpertRequestFact> = {};
  const stages = new Set(['selected', 'pending', 'claimed', 'admitted', 'request-built', 'error', 'unknown', 'canceled']);
  for (const [id, request] of Object.entries(value.requests)) {
    if (!isRecord(request) || typeof request.intentHash !== 'string' || typeof request.promptHash !== 'string'
      || typeof request.targetMessageId !== 'string' || typeof request.stage !== 'string' || !stages.has(request.stage)
      || typeof request.conflict !== 'boolean') throw protocolError('invalid_response', 'Invalid expert request');
    requests[id] = {
      intentHash: request.intentHash, promptHash: request.promptHash,
      expert: request.expert === null ? null : readExpertRef(request.expert), targetMessageId: request.targetMessageId,
      stage: request.stage as ExpertStage,
      observedMessageId: request.observedMessageId === null ? null : requiredString(request.observedMessageId),
      intentSeq: requiredInteger(request.intentSeq, false),
      selectedSeq: nullableInteger(request.selectedSeq, false), claimedSeq: nullableInteger(request.claimedSeq, false),
      admittedSeq: nullableInteger(request.admittedSeq, false), builtSeq: nullableInteger(request.builtSeq, false),
      builtTurn: nullableInteger(request.builtTurn, true), conflict: request.conflict,
      ...(request.error === undefined ? {} : { error: requiredString(request.error) }),
    };
  }
  const pendingByMessage: Record<string, string> = {};
  for (const [id, requestId] of Object.entries(value.pendingByMessage)) pendingByMessage[id] = requiredString(requestId);
  return {
    inheritedEventCount, runs, requests,
    inbox: {
      'next-turn': value.inbox['next-turn'].map((id) => requiredString(id)),
      'next-step': value.inbox['next-step'].map((id) => requiredString(id)),
    },
    pendingByMessage,
    claimQueue: value.claimQueue.map((id) => requiredString(id)),
    activeStep: readActiveStep(value.activeStep),
    view: readWireView(value.view),
  };
}

function readActiveStep(value: unknown): ExpertProjectionFact['activeStep'] {
  if (value === null) return null;
  if (!isRecord(value) || !Array.isArray(value.targets) || !Array.isArray(value.admitted)) {
    throw protocolError('invalid_response', 'Invalid active expert step');
  }
  return {
    turn: requiredInteger(value.turn, true), step: requiredInteger(value.step, true),
    targets: value.targets.map((id) => requiredString(id)), admitted: value.admitted.map((id) => requiredString(id)),
  };
}

function integer(value: unknown, key: string, positive: boolean): number | null {
  if (!isRecord(value)) return null;
  const candidate = value[key];
  return Number.isSafeInteger(candidate) && Number(candidate) >= (positive ? 1 : 0) ? Number(candidate) : null;
}

function requiredInteger(value: unknown, positive: boolean): number {
  const result = integer({ value }, 'value', positive);
  if (result === null) throw protocolError('invalid_response', 'Invalid projection integer');
  return result;
}

function nullableInteger(value: unknown, positive: boolean): number | null {
  return value === null ? null : requiredInteger(value, positive);
}

function requiredString(value: unknown): string {
  if (typeof value !== 'string' || !value) throw protocolError('invalid_response', 'Invalid projection string');
  return value;
}

function omit(record: Readonly<Record<string, string>>, key: string): Readonly<Record<string, string>> {
  if (!(key in record)) return record;
  const next = { ...record }; delete next[key]; return next;
}

function sha256(value: string): string { return createHash('sha256').update(value, 'utf8').digest('hex'); }

// Used by runtime pre-step comparisons without conflating explicit standard selection with no fact.
export function selectionIdentity(ref: ExpertRefV1 | null): string {
  return ref ? `${ref.expertId}@${ref.version}:${ref.sha256}` : 'standard';
}

export { sameRef };

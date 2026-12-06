import type { ExpertRefV1 } from '../../types.js';
import { isRecord } from '../../types.js';
import { protocolError } from '../request-cache.js';
import { readExpertRef, sameRef } from './schema.js';
import type { LogEvent } from './projection.js';

export const PRESELECT_COMMAND = 'expert-preselect';
export const PRESELECT_PROJECTION = 'dshConnectExpertPreselect';
export const EXPERT_GUARD_ID = 'dsh-connect/expert';

export interface PreselectIntent {
  readonly v: 1;
  readonly sessionId: string;
  readonly workspaceId: string;
  readonly requestId: string;
  readonly expert: ExpertRefV1 | null;
  readonly clearExpert?: true;
}

export interface PreselectState {
  readonly requiredGuardIds: readonly string[];
  readonly selected: { readonly expert: ExpertRefV1 | null; readonly requestId: string; readonly seq: number } | null;
  readonly requests: Readonly<Record<string, { readonly intent: PreselectIntent; readonly runSeq: number; readonly status: 'pending' | 'done' | 'error' }>>;
  readonly runs: Readonly<Record<string, string>>;
  readonly malformedRuns: Readonly<Record<string, number>>;
  readonly unknown: boolean;
  readonly latestRequestHeaderSeq: number;
}

export function readPreselectIntent(input: unknown): PreselectIntent {
  let value = input;
  if (typeof value === 'string') {
    try { value = JSON.parse(value); } catch { throw protocolError('invalid_request', 'Invalid expert preselection JSON'); }
  }
  if (!isRecord(value) || Array.isArray(value)
    || Object.keys(value).some((key) => !['v', 'sessionId', 'workspaceId', 'requestId', 'expert', 'clearExpert'].includes(key))) {
    throw protocolError('invalid_request', 'Invalid expert preselection fields');
  }
  if (value.v !== 1) throw protocolError('invalid_request', 'Unsupported expert preselection version');
  for (const key of ['sessionId', 'workspaceId', 'requestId'] as const) {
    if (typeof value[key] !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(value[key])) {
      throw protocolError('invalid_request', `Invalid ${key}`);
    }
  }
  const expert = value.expert === null ? null : readExpertRef(value.expert);
  if ((expert === null) !== (value.clearExpert === true) || (expert !== null && value.clearExpert !== undefined)) {
    throw protocolError('invalid_request', 'Explicit clear requires expert:null and clearExpert:true');
  }
  return { v: 1, sessionId: value.sessionId as string, workspaceId: value.workspaceId as string,
    requestId: value.requestId as string, expert, ...(expert === null ? { clearExpert: true as const } : {}) };
}

export function emptyPreselectState(): PreselectState {
  return { requiredGuardIds: [], selected: null, requests: {}, runs: {}, malformedRuns: {}, unknown: false, latestRequestHeaderSeq: -1 };
}

export function foldPreselect(state: PreselectState, event: LogEvent): PreselectState {
  if (event.type === 'session/prompt-guard') {
    if (!isRecord(event.data) || !Array.isArray(event.data.requiredGuardIds)
      || !event.data.requiredGuardIds.every((id) => typeof id === 'string')) return { ...state, unknown: true };
    return { ...state, requiredGuardIds: event.data.requiredGuardIds as string[] };
  }
  if (event.type === 'request/header') return { ...state, latestRequestHeaderSeq: event.seq };
  if (event.type === 'command/run' && isRecord(event.data) && event.data.name === PRESELECT_COMMAND) {
    if (typeof event.data.commandId !== 'string') return { ...state, unknown: true };
    try {
      const intent = readPreselectIntent(event.data.args);
      const previous = state.requests[intent.requestId];
      if (previous && (previous.status !== 'pending' || JSON.stringify(previous.intent) !== JSON.stringify(intent))) {
        // A completed logical request cannot be reopened by another physical command/run.
        return { ...state, malformedRuns: { ...state.malformedRuns, [event.data.commandId]: event.seq } };
      }
      return { ...state, requests: { ...state.requests, [intent.requestId]: { intent, runSeq: previous?.runSeq ?? event.seq, status: 'pending' } },
        runs: { ...state.runs, [event.data.commandId]: intent.requestId } };
    } catch { return { ...state, malformedRuns: { ...state.malformedRuns, [event.data.commandId]: event.seq } }; }
  }
  if (event.type === 'command/done' && isRecord(event.data) && typeof event.data.commandId === 'string') {
    if (event.data.commandId in state.malformedRuns) {
      if (event.data.kind !== 'error') return { ...state, unknown: true };
      const malformedRuns = { ...state.malformedRuns }; delete malformedRuns[event.data.commandId];
      return { ...state, malformedRuns };
    }
    const requestId = state.runs[event.data.commandId];
    const request = requestId ? state.requests[requestId] : undefined;
    if (!requestId || !request) return state;
    if (event.data.kind !== 'success' && event.data.kind !== 'error') return { ...state, unknown: true };
    const status = event.data.kind === 'success' ? 'done' : 'error';
    if (request.status !== 'pending' && request.status !== status) return { ...state, unknown: true };
    return { ...state, requests: { ...state.requests, [requestId]: { ...request, status } },
      selected: status === 'done' ? { expert: request.intent.expert, requestId, seq: event.seq } : state.selected };
  }
  return state;
}

export function preselectProjectionDefinition() {
  return { key: PRESELECT_PROJECTION, stateVersion: 3,
    stateSchema: { parse: readPreselectState },
    init: () => emptyPreselectState(), apply: foldPreselect,
    wire: { summary: false, viewSchema: { parse: readPreselectState }, view: (state: PreselectState) => state },
  } as const;
}

export function readPreselectState(value: unknown): PreselectState {
  if (!isRecord(value) || !Array.isArray(value.requiredGuardIds) || !isRecord(value.requests)
    || !isRecord(value.runs) || !isRecord(value.malformedRuns) || typeof value.unknown !== 'boolean'
    || !Number.isSafeInteger(value.latestRequestHeaderSeq)) throw protocolError('invalid_response', 'Unknown expert preselection');
  const selected = value.selected;
  const selection = selected === null ? null : isRecord(selected) && typeof selected.requestId === 'string'
    && Number.isSafeInteger(selected.seq) ? { expert: selected.expert === null ? null : readExpertRef(selected.expert),
      requestId: selected.requestId, seq: selected.seq as number } : null;
  if (selected !== null && !selection) throw protocolError('invalid_response', 'Unknown expert preselection');
  const requests: Record<string, { intent: PreselectIntent; runSeq: number; status: 'pending' | 'done' | 'error' }> = {};
  for (const [id, request] of Object.entries(value.requests)) {
    if (!isRecord(request) || !Number.isSafeInteger(request.runSeq) || Number(request.runSeq) < 0
      || !['pending', 'done', 'error'].includes(String(request.status))) throw protocolError('invalid_response', 'Unknown expert request');
    requests[id] = { intent: readPreselectIntent(request.intent), runSeq: request.runSeq as number,
      status: request.status as 'pending' | 'done' | 'error' };
  }
  const runs: Record<string, string> = {};
  for (const [id, requestId] of Object.entries(value.runs)) {
    if (typeof requestId !== 'string') throw protocolError('invalid_response', 'Unknown expert run');
    runs[id] = requestId;
  }
  const malformedRuns: Record<string, number> = {};
  for (const [commandId, seq] of Object.entries(value.malformedRuns)) {
    if (!Number.isSafeInteger(seq) || Number(seq) < 0 || commandId in runs) {
      throw protocolError('invalid_response', 'Unknown malformed preselection');
    }
    malformedRuns[commandId] = seq as number;
  }
  if (!value.requiredGuardIds.every((id) => typeof id === 'string')) throw protocolError('invalid_response', 'Unknown guard requirement');
  return { requiredGuardIds: value.requiredGuardIds as string[], selected: selection, requests, runs, malformedRuns,
    unknown: value.unknown, latestRequestHeaderSeq: value.latestRequestHeaderSeq as number };
}

export function matchingPreselectRequest(state: PreselectState, intent: PreselectIntent): 'new' | 'done' | 'pending' | 'unknown' {
  if (state.unknown || Object.keys(state.malformedRuns).length) return 'unknown';
  const previous = state.requests[intent.requestId];
  if (!previous) return 'new';
  if (!sameRef(previous.intent.expert, intent.expert) || previous.intent.workspaceId !== intent.workspaceId
    || previous.intent.sessionId !== intent.sessionId) throw protocolError('idempotency_conflict', 'requestId identifies another preselection');
  return previous.status === 'done' ? 'done' : previous.status === 'pending' ? 'pending' : 'unknown';
}

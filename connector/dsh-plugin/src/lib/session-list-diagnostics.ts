/** Owner-local, bounded view of fixed-format session.list lifecycle markers. */
export interface SessionListDiagnostic {
  readonly requestHash: string;
  readonly stage: 'received' | 'host_started' | 'host_pending' | 'host_finished' | 'response_constructed' | 'response_bytes' | 'send_queued' | 'send_failed';
  readonly observedAt: string;
  readonly hostElapsedMs?: number;
  readonly responseBytes?: number;
  readonly sendCategory?: 'payload_too_large' | 'connector_backpressure' | 'connector_offline' | 'other';
  readonly hostTimedOut: boolean;
  readonly hostFinished: boolean;
  readonly outcome?: 'success' | 'error';
  readonly category?: 'timeout' | 'cancelled' | 'request' | 'host';
}

const DIAGNOSTIC_LIMIT = 8;
const PREFIX = /^DSH Connect session\.list trace=\d+ requestHash=([0-9a-f]{16}) (.+)$/;
const FINISHED = /^host_finished outcome=(success|error)(?: category=(timeout|cancelled|request|host))? elapsedMs=(\d+)$/;
const PENDING = /^host_timeout pending=true elapsedMs=(\d+)$/;
const RESPONSE = /^response_constructed outcome=(success|error)(?: category=(timeout|cancelled|request|host))?$/;
const SIZE = /^response_bytes value=(\d+)$/;
const SEND_FAILED = /^send_failed category=(payload_too_large|connector_backpressure|connector_offline|other)$/;

/** Keeps only hashed request identity and fixed lifecycle fields; never stores raw logs. */
export class SessionListDiagnostics {
  readonly #entries = new Map<string, SessionListDiagnostic>();

  record(line: string): void {
    const parsed = PREFIX.exec(line);
    if (!parsed) return;
    const [, requestHash, detail] = parsed;
    if (!requestHash || !detail) return;
    const previous = this.#entries.get(requestHash);
    const base: SessionListDiagnostic = previous ?? {
      requestHash, stage: 'received', observedAt: new Date().toISOString(), hostTimedOut: false, hostFinished: false,
    };
    let next: SessionListDiagnostic;
    if (detail === 'command_received') {
      next = { requestHash, stage: 'received', observedAt: new Date().toISOString(), hostTimedOut: false, hostFinished: false };
    } else if (detail === 'host_started') {
      next = { ...base, stage: 'host_started', observedAt: new Date().toISOString() };
    } else if (PENDING.exec(detail)) {
      const elapsedMs = Number(PENDING.exec(detail)?.[1]);
      next = { ...base, stage: 'host_pending', observedAt: new Date().toISOString(), hostTimedOut: true, hostElapsedMs: elapsedMs };
    } else if (FINISHED.exec(detail)) {
      const match = FINISHED.exec(detail);
      if (!match) return;
      next = {
        ...base, stage: 'host_finished', observedAt: new Date().toISOString(), hostFinished: true,
        hostElapsedMs: Number(match[3]), outcome: match[1] as 'success' | 'error',
        ...(match[2] ? { category: match[2] as SessionListDiagnostic['category'] } : {}),
      };
    } else if (RESPONSE.exec(detail)) {
      const match = RESPONSE.exec(detail);
      if (!match) return;
      next = {
        ...base, stage: 'response_constructed', observedAt: new Date().toISOString(),
        outcome: match[1] as 'success' | 'error',
        ...(match[2] ? { category: match[2] as SessionListDiagnostic['category'] } : {}),
      };
    } else if (detail === 'send_queued') {
      next = { ...base, stage: 'send_queued', observedAt: new Date().toISOString() };
    } else if (SIZE.exec(detail)) {
      next = { ...base, stage: 'response_bytes', observedAt: new Date().toISOString(), responseBytes: Number(SIZE.exec(detail)?.[1]) };
    } else if (SEND_FAILED.exec(detail)) {
      const match = SEND_FAILED.exec(detail);
      if (!match) return;
      next = { ...base, stage: 'send_failed', observedAt: new Date().toISOString(), sendCategory: match[1] as SessionListDiagnostic['sendCategory'] };
    } else {
      return;
    }
    this.#entries.delete(requestHash);
    this.#entries.set(requestHash, next);
    if (this.#entries.size > DIAGNOSTIC_LIMIT) {
      const oldest = this.#entries.keys().next().value;
      if (oldest !== undefined) this.#entries.delete(oldest);
    }
  }

  recent(): readonly SessionListDiagnostic[] {
    return [...this.#entries.values()].reverse();
  }
}

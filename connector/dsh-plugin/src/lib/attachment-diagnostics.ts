export type AttachmentDiagnosticStage = 'read' | 'upload';
export type AttachmentDiagnosticOutcome = 'started' | 'succeeded' | 'failed';

/**
 * Display-safe attachment lifecycle facts. Never add paths, display names,
 * error messages, file bytes, session ids, workspace ids or credentials here.
 */
export interface AttachmentFetchDiagnostic {
  readonly stage: AttachmentDiagnosticStage;
  readonly outcome: AttachmentDiagnosticOutcome;
  readonly attachmentId: string;
  readonly source: 'deliverable' | 'tool' | 'message';
  readonly bytes?: number;
  readonly errorName?: string;
  readonly errorCode?: string;
  readonly causeName?: string;
  readonly causeCode?: string;
  readonly httpStatus?: number;
}

export type AttachmentDiagnosticSink = (diagnostic: AttachmentFetchDiagnostic) => void;

export interface AttachmentDiagnosticEntry extends AttachmentFetchDiagnostic {
  readonly observedAt: string;
}

const DIAGNOSTIC_LIMIT = 64;

/** Owner-local, bounded diagnostics readable through Connector status RPC. */
export class AttachmentDiagnostics {
  readonly #entries: AttachmentDiagnosticEntry[] = [];

  record(diagnostic: AttachmentFetchDiagnostic): AttachmentDiagnosticEntry {
    const entry: AttachmentDiagnosticEntry = {
      ...diagnostic,
      observedAt: new Date().toISOString(),
    };
    this.#entries.push(entry);
    if (this.#entries.length > DIAGNOSTIC_LIMIT) this.#entries.shift();
    return entry;
  }

  recent(): readonly AttachmentDiagnosticEntry[] {
    return [...this.#entries].reverse();
  }
}

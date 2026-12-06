import type { Peer, RpcResult } from '../../host-api.js';
import { isRecord } from '../../types.js';
import { onlyKeys, text } from './connector.js';
import type { ExpertRuntime } from './runtime.js';

/** Legacy endpoints retained only for old Session facts and request reconciliation. */
export type ExpertLocalEndpoint =
  | 'expert.draft.list' | 'expert.draft.upsert' | 'expert.draft.prepare' | 'expert.personal.save'
  | 'expert.submission.submit' | 'expert.catalog.list' | 'expert.catalog.install'
  | 'expert.local.list' | 'expert.session.get' | 'expert.session.prompt' | 'expert.session.select' | 'expert.session.wake'
  | 'expert.session.reconcileMalformed' | 'expert.session.reconcile';

export async function expertLocalRpc(
  endpoint: ExpertLocalEndpoint, payload: unknown, peer: Peer, signal: AbortSignal,
  runtime: ExpertRuntime,
): Promise<RpcResult> {
  if (peer.principal.kind !== 'owner') return failure('remote-access/denied', 'Owner peer required');
  try {
    switch (endpoint) {
      case 'expert.draft.list':
        onlyKeys(payload ?? {}, []); return { ok: true, value: { items: await runtime.listDrafts() } };
      case 'expert.session.get':
        onlyKeys(payload, ['sessionId', 'workspaceId']);
        return { ok: true, value: await runtime.getSession(text(payload.sessionId, 'sessionId', 128),
          payload.workspaceId === undefined ? undefined : text(payload.workspaceId, 'workspaceId', 128), signal) };
      case 'expert.session.reconcile':
        onlyKeys(payload, ['sessionId', 'requestId']);
        return { ok: true, value: await runtime.reconcilePrompt(text(payload.sessionId, 'sessionId', 128),
          text(payload.requestId, 'requestId', 128)) };
      default:
        return failure('method_not_supported', 'legacy_expert_retired: use the new local Expert management');
    }
  } catch (error) {
    return failure(isRecord(error) && typeof error.code === 'string' ? error.code : 'gateway/internal',
      error instanceof Error ? error.message : String(error));
  }
}

function failure(code: string, message: string): RpcResult {
  return { ok: false, error: { code, message, details: {} } };
}
